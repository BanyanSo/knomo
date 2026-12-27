import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";
import { ensureObsidianStub } from "./helpers/obsidianStub";

// 真实 Chromium 布局验证第一阶段：原生手机 52px FAB、左栏滚动与安全区、Composer 收键盘避让、设置页末项。
test("原生手机基础布局与左栏在多尺寸、横竖屏与亮暗主题下无遮挡且命中达标", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async () => {
	await ensureObsidianStub();
	const { getMobileContentBottomOcclusion } = await import("../src/ui/MobileNavbarCompactController");
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	const css = readFileSync("styles.css", "utf8");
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

		for (const theme of ["theme-light", "theme-dark"]) {
			for (const [width, height, label] of viewports) {
				await page.setViewportSize({ width, height });
				await page.setContent(`<style>
					${css}
					body {
						margin: 0;
						display: block;
						--safe-area-inset-top: 44px;
						--safe-area-inset-bottom: 34px;
						--safe-area-inset-left: 0px;
						--safe-area-inset-right: 0px;
						--native-header-inset: 54px;
						--mobile-toolbar-height: 56px;
						--background-primary: ${theme === "theme-dark" ? "#1e1e1e" : "#ffffff"};
						--background-secondary: ${theme === "theme-dark" ? "#262626" : "#f5f5f5"};
						--background-modifier-border: ${theme === "theme-dark" ? "#3a3a3a" : "#e0e0e0"};
						--background-modifier-hover: rgba(100, 120, 230, 0.16);
						--text-normal: ${theme === "theme-dark" ? "#eee" : "#222"};
						--text-muted: ${theme === "theme-dark" ? "#aaa" : "#666"};
						--text-faint: ${theme === "theme-dark" ? "#888" : "#999"};
						--text-on-accent: #fff;
						--interactive-accent: #6c7bf0;
						--size-4-2: 8px;
						--size-4-4: 16px;
						--size-4-6: 24px;
						--radius-s: 6px;
						--border-width: 1px;
					}
					.workspace-leaf-content[data-type="knomo-view"] {
						position: relative;
						width: 100vw;
						height: 100vh;
						overflow: hidden;
					}
					.knomo-view-host, .knomo-plugin.knomo-view, .knomo-shell, .knomo-main, .knomo-content-column {
						height: 100%;
					}
				</style>
				<body class="is-mobile is-phone has-native-chrome ${theme}">
					<div class="workspace-leaf-content" data-type="knomo-view">
						<div class="view-content knomo-view-host">
							<div class="knomo-plugin knomo-view is-layout-mobile is-native-mobile">
								<div class="knomo-shell"><div class="knomo-main"><div class="knomo-content-column">
									<div class="knomo-card-flow" id="flow">
										${Array.from({ length: 12 }, (_, i) => `<article class="knomo-card" id="card-${i}" style="height:100px;margin-bottom:12px">Memo ${i}</article>`).join("")}
									</div>
								</div></div></div>
							</div>
						</div>
						<button type="button" class="knomo-mobile-create-fab is-native-mobile" id="fab">
							<svg width="22" height="22"><path d="M2 2L20 20"/></svg>
						</button>
					</div>
				</body>`);

				const fabGeometry = await page.locator("#fab").evaluate((button: HTMLElement) => {
					const rect = button.getBoundingClientRect();
					return {
						width: Math.round(rect.width),
						height: Math.round(rect.height),
						bottomGap: Math.round(window.innerHeight - rect.bottom),
						rightGap: Math.round(window.innerWidth - rect.right),
					};
				});
				assert.equal(fabGeometry.width, 52, `${theme}/${label} FAB 宽应为 52px`);
				assert.equal(fabGeometry.height, 52, `${theme}/${label} FAB 高应为 52px`);
				assert.ok(fabGeometry.bottomGap >= 34 + 56, `${theme}/${label} FAB 应避让底部安全区与原生底栏，实际=${fabGeometry.bottomGap}`);
				assert.ok(fabGeometry.rightGap >= 16, `${theme}/${label} FAB 应保留右边距`);

				// FAB 可见时（visible = true）：真实计算 --knomo-mobile-create-fab-occlusion，滚到底部时末卡完整高出 FAB 顶缘
				const fabMeasure = await page.evaluate(() => {
					const host = document.querySelector<HTMLElement>(".knomo-view-host")!;
					const fab = document.getElementById("fab")!;
					return {
						visible: fab.getClientRects().length > 0,
						hostBottom: host.getBoundingClientRect().bottom,
						fabTop: fab.getBoundingClientRect().top,
					};
				});
				assert.equal(fabMeasure.visible, true, `${theme}/${label} FAB 应具备真实可见矩形`);
				const occlusion = getMobileContentBottomOcclusion(
					fabMeasure.hostBottom,
					fabMeasure.fabTop,
					fabMeasure.visible,
				);
				assert.ok(
					occlusion !== null && occlusion >= 34 + 56 + 52,
					`${theme}/${label} FAB 可见时避让高度应覆盖底栏与 FAB 本体，实际=${occlusion}`,
				);
				const gapAboveFab = await page.evaluate((value: number) => {
					const host = document.querySelector<HTMLElement>(".knomo-view-host")!;
					const fab = document.getElementById("fab")!;
					const flow = document.getElementById("flow")!;
					host.style.setProperty("--knomo-mobile-create-fab-occlusion", `${value}px`);
					flow.scrollTop = flow.scrollHeight;
					const lastRect = document.getElementById("card-11")!.getBoundingClientRect();
					const fabRect = fab.getBoundingClientRect();
					return Math.round(fabRect.top - lastRect.bottom);
				}, occlusion);
				assert.ok(
					gapAboveFab >= 0,
					`${theme}/${label} FAB 可见时末卡底部不应被 FAB 遮挡，实际间距=${gapAboveFab}`,
				);

				// 隐藏 FAB 后，列表滚到底部时末卡仍完整高出宿主底部栏 + 安全区
				await page.evaluate(() => {
					const host = document.querySelector<HTMLElement>(".knomo-view-host")!;
					host.style.setProperty("--knomo-mobile-create-fab-occlusion", "0px");
					document.getElementById("fab")!.remove();
					const flow = document.getElementById("flow")!;
					flow.scrollTop = flow.scrollHeight;
				});
				const lastCardClearance = await page.evaluate(() => {
					const last = document.getElementById("card-11")!.getBoundingClientRect();
					return Math.round(window.innerHeight - last.bottom);
				});
				assert.ok(lastCardClearance >= 34 + 56, `${theme}/${label} 末卡应滚出底栏遮挡区，实际=${lastCardClearance}`);
			}
		}

		// 验证左栏 KnomoNavigatorView 在独立侧栏 WebView 中的品牌区、无障碍隐藏文案、全部标签间隔、44px 命中与回收站/设置底部安全避让
		await page.setViewportSize({ width: 320, height: 640 });
		await page.setContent(`<style>
			${css}
			body {
				margin: 0;
				height: 100vh;
				--safe-area-inset-bottom: 34px;
				--mobile-toolbar-height: 56px;
				--background-primary: #fff;
				--background-secondary: #f5f5f5;
				--text-normal: #222;
				--text-muted: #666;
				--text-faint: #888;
				--size-4-2: 8px;
				--radius-s: 6px;
				--border-width: 1px;
			}
			.workspace-leaf-content[data-type="knomo-navigator-view"] { width: 100%; height: 100vh; display: flex; flex-direction: column; }
		</style>
		<body class="is-mobile is-sidebar-web-view theme-light">
			<div class="workspace-leaf-content" data-type="knomo-navigator-view">
				<div class="view-content knomo-navigator-host" style="flex:1;min-height:0">
					<div class="knomo-plugin knomo-navigator-view is-sidebar-web-view is-mobile-panel" id="nav-root">
						<div class="knomo-sidebar-header">
							<div class="knomo-brand">
								<div class="knomo-brand-title" id="brand-title"><span class="knomo-brand-logo"><svg width="20" height="20"></svg></span><span>Knomo</span></div>
								<div class="knomo-brand-subtitle" id="brand-subtitle">当下念想，潺潺光阴</div>
							</div>
						</div>
						<span class="knomo-visually-hidden" id="stats-label">统计</span>
						<div class="knomo-sidebar-stats">
							<div class="knomo-stat"><div class="knomo-stat-value" id="first-stat-value">42</div><div class="knomo-stat-label" id="first-stat-label">笔记</div></div>
							<div class="knomo-stat"><div class="knomo-stat-value">12</div><div class="knomo-stat-label">标签</div></div>
							<div class="knomo-stat"><div class="knomo-stat-value">8</div><div class="knomo-stat-label">图片</div></div>
						</div>
						<span class="knomo-visually-hidden" id="nav-label">范围</span>
						<nav class="knomo-nav" id="nav-menu">
							<button type="button" class="knomo-nav-button is-active" data-nav="all"><span class="knomo-button-icon" id="first-nav-icon">I</span><span class="knomo-button-label">全部笔记</span></button>
							<button type="button" class="knomo-nav-button" data-nav="things"><span class="knomo-button-icon">I</span><span class="knomo-button-label">勾事记</span></button>
						</nav>
						<div class="knomo-tag-section">
							<div class="knomo-section-label" id="all-tags-label">全部标签</div>
							<div class="knomo-tag-list" id="all-tags-list">
								${Array.from({ length: 18 }, (_, i) => `<div class="knomo-tag-node"><div class="knomo-tag-row"><button type="button" class="knomo-tag-nav" data-tag="tag-${i}">tag-${i}</button><button type="button" class="knomo-tag-toggle" data-tag-toggle="tag-${i}"><span>${i + 1}</span></button></div></div>`).join("")}
							</div>
						</div>
						<div class="knomo-trash-section">
							<button type="button" class="knomo-nav-button knomo-trash-nav-button" id="trash-btn" data-nav="trash">回收站</button>
							<button type="button" class="knomo-nav-button knomo-settings-nav-button" id="settings-btn" data-action="open-settings">设置</button>
						</div>
					</div>
				</div>
			</div>
		</body>`);

		const navMetrics = await page.evaluate(() => {
			const root = document.getElementById("nav-root")!;
			const brandTitleRect = document.getElementById("brand-title")!.getBoundingClientRect();
			const logoRect = root.querySelector(".knomo-brand-logo")!.getBoundingClientRect();
			const nameRect = root.querySelector(".knomo-brand-title span:last-child")!.getBoundingClientRect();
			const brandSubtitleRect = document.getElementById("brand-subtitle")!.getBoundingClientRect();
			const firstStatValueRect = document.getElementById("first-stat-value")!.getBoundingClientRect();
			const firstStatLabelRect = document.getElementById("first-stat-label")!.getBoundingClientRect();
			const firstNavIconRect = document.getElementById("first-nav-icon")!.getBoundingClientRect();
			const statsLabelRect = document.getElementById("stats-label")!.getBoundingClientRect();
			const navLabelRect = document.getElementById("nav-label")!.getBoundingClientRect();
			const navMenuRect = document.getElementById("nav-menu")!.getBoundingClientRect();
			const allTagsLabelRect = document.getElementById("all-tags-label")!.getBoundingClientRect();
			const allTagsListRect = document.getElementById("all-tags-list")!.getBoundingClientRect();
			const tagBtn = root.querySelector<HTMLElement>(".knomo-tag-nav")!.getBoundingClientRect();
			const toggleBtn = root.querySelector<HTMLElement>(".knomo-tag-toggle")!.getBoundingClientRect();
			root.scrollTop = root.scrollHeight;
			const trashRect = document.getElementById("trash-btn")!.getBoundingClientRect();
			const settingsRect = document.getElementById("settings-btn")!.getBoundingClientRect();
			return {
				position: getComputedStyle(root).position,
				scrollable: root.scrollHeight > root.clientHeight,
				brandVisible: brandTitleRect.height > 10 && brandSubtitleRect.height > 10,
				logoAligned: logoRect.width > 0 && logoRect.right < nameRect.left &&
					Math.abs(logoRect.top + logoRect.height / 2 - nameRect.top - nameRect.height / 2) < 1,
				brandTitleLeft: Math.round(brandTitleRect.left),
				brandSubtitleLeft: Math.round(brandSubtitleRect.left),
				firstStatValueLeft: Math.round(firstStatValueRect.left),
				firstStatLabelLeft: Math.round(firstStatLabelRect.left),
				firstNavIconLeft: Math.round(firstNavIconRect.left),
				hiddenLabelsCollapsed: statsLabelRect.width <= 1 && statsLabelRect.height <= 1 && navLabelRect.width <= 1 && navLabelRect.height <= 1,
				allTagsGapTop: Math.round(allTagsLabelRect.top - navMenuRect.bottom),
				allTagsGapBottom: Math.round(allTagsListRect.top - allTagsLabelRect.bottom),
				tagHeight: Math.round(tagBtn.height),
				toggleHeight: Math.round(toggleBtn.height),
				settingsBelowTrash: settingsRect.top >= trashRect.bottom,
				settingsHeight: Math.round(settingsRect.height),
				settingsBottomGap: Math.round(window.innerHeight - settingsRect.bottom),
			};
		});
		assert.notEqual(navMetrics.position, "fixed", "宿主左栏不得套用原内部抽屉 fixed 定位");
		assert.equal(navMetrics.scrollable, true, "长标签树应可在左栏内滚动");
		assert.equal(navMetrics.brandVisible, true, "左栏应显示 Knomo 品牌标题与副标题");
		assert.ok(navMetrics.logoAligned, "原生左栏 Logo 应在名称左侧并垂直居中");
		assert.equal(navMetrics.brandTitleLeft, navMetrics.firstNavIconLeft, `原生左栏 Knomo 标题应与菜单图标左对齐 (${navMetrics.brandTitleLeft} vs ${navMetrics.firstNavIconLeft})`);
		assert.equal(navMetrics.brandSubtitleLeft, navMetrics.firstNavIconLeft, `原生左栏副标题应与菜单图标左对齐 (${navMetrics.brandSubtitleLeft} vs ${navMetrics.firstNavIconLeft})`);
		assert.equal(navMetrics.firstStatValueLeft, navMetrics.firstNavIconLeft, `原生左栏统计数字应与菜单图标左对齐 (${navMetrics.firstStatValueLeft} vs ${navMetrics.firstNavIconLeft})`);
		assert.equal(navMetrics.firstStatLabelLeft, navMetrics.firstNavIconLeft, `原生左栏统计标签应与菜单图标左对齐 (${navMetrics.firstStatLabelLeft} vs ${navMetrics.firstNavIconLeft})`);
		assert.equal(navMetrics.hiddenLabelsCollapsed, true, "统计与范围无障碍文本不得在左栏可见占位");
		assert.equal(navMetrics.allTagsGapTop, 12, "全部标签与上方导航的间距应与原侧边栏一致（12px）");
		assert.equal(navMetrics.allTagsGapBottom, 8, "全部标签与下方标签列表的间距应与原侧边栏一致（8px）");
		assert.ok(navMetrics.tagHeight >= 44 && navMetrics.toggleHeight >= 44, "左栏标签与展开按钮命中高度须 ≥ 44px");
		assert.equal(navMetrics.settingsBelowTrash, true, "设置入口应位于回收站下方");
		assert.ok(navMetrics.settingsHeight >= 44, "设置入口命中高度须 ≥ 44px");
		assert.ok(navMetrics.settingsBottomGap >= 34 + 56, `设置入口滚到底部后须避开底部切换器，实际=${navMetrics.settingsBottomGap}`);

		// 验证桌面左侧宿主面板与原侧边栏在全部标签间距和标签行高上保持一致
		await page.setViewportSize({ width: 320, height: 640 });
		await page.setContent(`<style>
			${css}
			body {
				margin: 0;
				height: 100vh;
				--background-primary: #fff;
				--background-secondary: #f5f5f5;
				--text-normal: #222;
				--text-muted: #666;
				--text-faint: #888;
				--size-4-2: 8px;
				--radius-s: 6px;
				--border-width: 1px;
			}
			.compare { display: flex; gap: 16px; height: 100vh; }
			.compare > div { width: 248px; height: 100vh; }
		</style>
		<body class="theme-light">
			<div class="compare">
				<div class="knomo-plugin is-layout-desktop-wide">
					<aside class="knomo-sidebar" id="legacy-sidebar">
						<nav class="knomo-nav"><button type="button" class="knomo-nav-button">全部笔记</button></nav>
						<div class="knomo-tag-section">
							<div class="knomo-section-label">全部标签</div>
							<div class="knomo-tag-list"><div class="knomo-tag-node"><div class="knomo-tag-row"><button type="button" class="knomo-tag-nav">work</button><span class="knomo-tag-count">2</span></div></div></div>
						</div>
					</aside>
				</div>
				<div class="workspace-leaf-content" data-type="knomo-navigator-view">
					<div class="view-content knomo-navigator-host" style="height:100%">
						<div class="knomo-plugin knomo-navigator-view" id="desktop-nav">
							<nav class="knomo-nav"><button type="button" class="knomo-nav-button">全部笔记</button></nav>
							<div class="knomo-tag-section">
								<div class="knomo-section-label">全部标签</div>
								<div class="knomo-tag-list"><div class="knomo-tag-node"><div class="knomo-tag-row"><button type="button" class="knomo-tag-nav">work</button><span class="knomo-tag-count">2</span></div></div></div>
							</div>
						</div>
					</div>
				</div>
			</div>
		</body>`);
		const desktopParity = await page.evaluate(() => {
			const measure = (root: HTMLElement) => {
				const nav = root.querySelector<HTMLElement>(".knomo-nav")!.getBoundingClientRect();
				const label = root.querySelector<HTMLElement>(".knomo-section-label")!.getBoundingClientRect();
				const list = root.querySelector<HTMLElement>(".knomo-tag-list")!.getBoundingClientRect();
				const tag = root.querySelector<HTMLElement>(".knomo-tag-nav")!.getBoundingClientRect();
				return {
					topGap: Math.round(label.top - nav.bottom),
					bottomGap: Math.round(list.top - label.bottom),
					tagHeight: Math.round(tag.height),
				};
			};
			return {
				legacy: measure(document.getElementById("legacy-sidebar")!),
				navigator: measure(document.getElementById("desktop-nav")!),
			};
		});
		assert.deepEqual(desktopParity.navigator, desktopParity.legacy, "桌面宿主左栏的「全部标签」上下间距与标签行高应与原侧边栏一致");

		// 验证原生手机下 Composer 键盘收起避让宿主底栏、键盘展开时不叠加多余底边距，且工具栏右端避让原生关闭键盘按钮
		await page.setViewportSize({ width: 393, height: 852 });
		await page.setContent(`<style>
			${css}
			body {
				margin: 0;
				--safe-area-inset-bottom: 34px;
				--safe-area-inset-right: 0px;
				--mobile-toolbar-height: 56px;
				--background-primary: #fff;
				--interactive-accent: #6c7bf0;
				--text-on-accent: #fff;
			}
		</style>
		<body class="is-mobile has-native-chrome theme-light">
			<div id="layer" class="knomo-plugin is-layout-mobile knomo-mobile-composer-layer is-active is-open is-native-mobile">
				<div class="knomo-mobile-composer-stage">
					<div class="knomo-mobile-composer-content">
						<div id="composer" class="knomo-composer">
							<div id="bar" class="knomo-composer-bar">
								<div class="knomo-tool-group">
									<button type="button" class="knomo-tool-button">#</button>
									<button type="button" class="knomo-tool-button">I</button>
									<button type="button" class="knomo-tool-button">T</button>
								</div>
								<div class="knomo-composer-actions">
									<button type="button" id="cancel-edit" class="knomo-cancel-edit-button">取消编辑</button>
									<button type="button" id="send-btn" class="knomo-send-button">S</button>
								</div>
							</div>
						</div>
					</div>
				</div>
			</div>
		</body>`);

		const composerMetrics = await page.evaluate(() => {
			const layer = document.getElementById("layer")!;
			const composer = document.getElementById("composer")!;
			const toolGroup = composer.querySelector<HTMLElement>(".knomo-tool-group")!;
			const firstToolBtn = toolGroup.querySelector<HTMLElement>(".knomo-tool-button")!;
			const sendBtn = document.getElementById("send-btn")!;
			const cancelBtn = document.getElementById("cancel-edit")!;
			const measureRightGap = () => Math.round(window.innerWidth - sendBtn.getBoundingClientRect().right);
			const centerY = (rect: DOMRect) => rect.top + rect.height / 2;

			const closedKeyboardPad = parseFloat(getComputedStyle(composer).paddingBottom);
			const closedSendRightGap = measureRightGap();
			const closedSendCenterDelta = Math.round(centerY(sendBtn.getBoundingClientRect()) - centerY(firstToolBtn.getBoundingClientRect()));

			layer.classList.add("is-keyboard-open");
			const openKeyboardPad = parseFloat(getComputedStyle(composer).paddingBottom);
			const openSendRect = sendBtn.getBoundingClientRect();
			const openToolBtnRect = firstToolBtn.getBoundingClientRect();
			const openCancelRect = cancelBtn.getBoundingClientRect();
			const openToolGroupRect = toolGroup.getBoundingClientRect();
			const openSendCenterDelta = Math.round(centerY(openSendRect) - centerY(openToolBtnRect));
			const openCancelCenterDelta = Math.round(centerY(openCancelRect) - centerY(openToolBtnRect));
			const openSendBefore = getComputedStyle(sendBtn, "::before");
			const openSendCircleWidth = Math.round(parseFloat(openSendBefore.width));
			const openSendCircleHeight = Math.round(parseFloat(openSendBefore.height));
			const openSendCircleRadius = openSendBefore.borderTopLeftRadius;
			const openCancelStyle = getComputedStyle(cancelBtn);
			const openSendRightGap = measureRightGap();
			const circleInset = (openSendRect.width - openSendCircleWidth) / 2;
			const visualCircleRightGap = Math.round(openSendRightGap + circleInset);
			const cancelLeftVisualGap = Math.round(
				(openCancelRect.left + parseFloat(openCancelStyle.paddingLeft)) - openToolGroupRect.right,
			);
			const cancelRightVisualGap = Math.round(
				(openSendRect.left + circleInset) - (openCancelRect.right - parseFloat(openCancelStyle.paddingRight)),
			);

			layer.classList.remove("is-native-mobile");
			const nonNativeOpenSendRect = sendBtn.getBoundingClientRect();
			const nonNativeOpenSendRightGap = measureRightGap();

			return {
				closedKeyboardPad,
				openKeyboardPad,
				closedSendRightGap,
				closedSendCenterDelta,
				openSendRightGap,
				openSendCenterDelta,
				openCancelCenterDelta,
				visualCircleRightGap,
				openSendWidth: Math.round(openSendRect.width),
				openSendHeight: Math.round(openSendRect.height),
				openSendCircleWidth,
				openSendCircleHeight,
				openSendCircleRadius,
				openCancelWidth: Math.round(openCancelRect.width),
				cancelLeftVisualGap,
				cancelRightVisualGap,
				nonNativeOpenSendWidth: Math.round(nonNativeOpenSendRect.width),
				nonNativeOpenSendRightGap,
			};
		});
		assert.ok(composerMetrics.closedKeyboardPad >= 90, `收键盘保留草稿时应避让底栏，实际=${composerMetrics.closedKeyboardPad}`);
		assert.ok(composerMetrics.openKeyboardPad <= 12, `展开软键盘时不得重复叠加底栏高度，实际=${composerMetrics.openKeyboardPad}`);
		assert.equal(composerMetrics.openSendWidth, 44, "原生移动端保存按钮触控宽度应保持 44px");
		assert.equal(composerMetrics.openSendHeight, 44, "原生移动端保存按钮触控高度应保持 44px");
		assert.equal(composerMetrics.openSendCircleWidth, 44, "原生移动端保存按钮视觉正圆直径应与原生关闭圆钮一致 (44px)");
		assert.equal(composerMetrics.openSendCircleHeight, 44, "原生移动端保存按钮视觉正圆高度应为 44px");
		assert.equal(composerMetrics.openSendCircleRadius, "50%", "原生移动端保存按钮应为正圆");
		assert.equal(
			composerMetrics.visualCircleRightGap,
			64,
			`原生键盘展开时保存按钮视觉圆右缘应距视口 64px（相对左缘 52px 的原生圆钮保留 12px 间距），实际=${composerMetrics.visualCircleRightGap}`,
		);
		assert.equal(composerMetrics.cancelLeftVisualGap, 12, `取消编辑文字左侧视觉间距应为 12px，实际=${composerMetrics.cancelLeftVisualGap}`);
		assert.equal(composerMetrics.cancelRightVisualGap, 12, `取消编辑文字右侧视觉间距应为 12px，实际=${composerMetrics.cancelRightVisualGap}`);
		assert.equal(composerMetrics.openSendCenterDelta, -4, `原生键盘展开时保存按钮中心应相对工具栏上移 4px 以对齐原生关闭圆钮，实际=${composerMetrics.openSendCenterDelta}`);
		assert.equal(composerMetrics.openCancelCenterDelta, 0, `取消编辑按钮应保持与工具栏垂直居中，不受保存按钮微调影响，实际=${composerMetrics.openCancelCenterDelta}`);
		assert.equal(composerMetrics.closedSendCenterDelta, 0, `键盘收起时保存按钮应回归与工具栏垂直居中，实际=${composerMetrics.closedSendCenterDelta}`);
		assert.ok(composerMetrics.openCancelWidth >= 44, "编辑模式取消编辑按钮应完整可见");
		assert.ok(composerMetrics.closedSendRightGap <= 20, `键盘收起时工具栏应恢复全宽，实际右距=${composerMetrics.closedSendRightGap}`);
		assert.equal(composerMetrics.nonNativeOpenSendWidth, 58, "非原生移动端应保持原 58px 胶囊保存按钮");
		assert.ok(composerMetrics.nonNativeOpenSendRightGap <= 20, `非原生移动端键盘展开时不应增加右侧避让，实际右距=${composerMetrics.nonNativeOpenSendRightGap}`);

		// 验证真实 Chromium 下 --native-header-inset 为 calc() 表达式时可解析出真实像素长度
		const envBundle = await build({
			stdin: {
				contents: 'export { getMobileNativeTopGuard } from "./src/ui/MobileNativeEnvironment";',
				resolveDir: process.cwd(),
				loader: "ts",
			},
			bundle: true,
			write: false,
			format: "iife",
			globalName: "NativeEnvFixture",
		});
		await page.setContent(`<style>
			${css}
			body {
				--safe-area-inset-top: 44px;
				--native-header-inset: calc(var(--safe-area-inset-top) + 48px);
			}
		</style><body class="is-mobile has-native-chrome"></body>`);
		await page.addScriptTag({ content: envBundle.outputFiles[0].text });
		const resolvedTopGuard = await page.evaluate(() => {
			Object.assign(document.body, {
				createDiv({ cls }: { cls: string }) {
					const el = document.createElement("div");
					el.className = cls;
					return document.body.appendChild(el);
				},
			});
			return (window as unknown as { NativeEnvFixture: { getMobileNativeTopGuard(doc: Document, fallback: number): number } })
				.NativeEnvFixture.getMobileNativeTopGuard(document, 52);
		});
		assert.equal(await page.locator(".knomo-css-length-probe").count(), 0);
		assert.equal(resolvedTopGuard, 92, "calc() 形式的 --native-header-inset 应解析为真实像素值");

		// 验证原生设置页（body.is-native-sheet）末项底部避开底部安全区
		await page.setViewportSize({ width: 393, height: 852 });
		await page.setContent(`<style>
			${css}
			body {
				margin: 0;
				--safe-area-inset-bottom: 34px;
			}
			.modal-content { height: 100vh; overflow-y: auto; }
		</style>
		<body class="is-mobile is-native-sheet theme-light">
			<div class="modal-content" id="sheet">
				<div class="knomo-settings-page">
					${Array.from({ length: 14 }, (_, i) => `<div class="setting-item" id="setting-${i}" style="height:80px">Item ${i}</div>`).join("")}
				</div>
			</div>
		</body>`);
		const settingsLastClearance = await page.evaluate(() => {
			const sheet = document.getElementById("sheet")!;
			sheet.scrollTop = sheet.scrollHeight;
			const last = document.getElementById("setting-13")!.getBoundingClientRect();
			return Math.round(window.innerHeight - last.bottom);
		});
		assert.ok(settingsLastClearance >= 34, `原生设置页末项应避让底部安全区，实际=${settingsLastClearance}`);

		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
});
