import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { ensureObsidianStub } from "./helpers/obsidianStub";
import { KnomoViewStateController } from "../src/ui/KnomoViewStateController";
import { DesktopSidebarStateController } from "../src/ui/DesktopSidebarStateController";
import type { CatalogLibraryIndexesResult } from "../src/types/catalogView";

async function fixture(layout: "mobile" | "desktop-narrow" | "desktop-wide") {
	await ensureObsidianStub();
	const { Platform } = await import("obsidian");
	Object.assign(Platform, { isMobile: layout === "mobile" });
	const { KnomoView } = await import("../src/ui/KnomoView");
	const dom = new JSDOM("<body><aside><div id='tags'></div><div id='stats'></div></aside></body>");
	interface Options { cls?: string; text?: string; attr?: Record<string, string> }
	Object.assign(dom.window.HTMLElement.prototype, {
		createEl(this: HTMLElement, tag: string, options: Options = {}) {
			const child = this.ownerDocument.createElement(tag);
			child.className = options.cls ?? ""; child.textContent = options.text ?? "";
			for (const [key, value] of Object.entries(options.attr ?? {})) child.setAttribute(key, value);
			this.appendChild(child); return child;
		},
		createDiv(this: HTMLElement, options: Options) { return this.createEl("div", options); },
		createSpan(this: HTMLElement, options: Options) { return this.createEl("span", options); },
		empty(this: HTMLElement) { this.replaceChildren(); },
		setAttr(this: HTMLElement, key: string, value: string) { this.setAttribute(key, value); },
		setText(this: HTMLElement, value: string) { this.textContent = value; },
		getText(this: HTMLElement) { return this.textContent ?? ""; },
		toggleClass(this: HTMLElement, name: string, active: boolean) { this.classList.toggle(name, active); },
		removeClass(this: HTMLElement, name: string) { this.classList.remove(name); },
	});
	const tags = dom.window.document.getElementById("tags")!;
	const stats = dom.window.document.getElementById("stats")!;
	const state = new KnomoViewStateController();
	state.activeTagKey = "project/child";
	const expanded = new Set(["project"]);
	const sidebar = new DesktopSidebarStateController(); sidebar.setCollapsed(true);
	const coverage = { kind: "complete" as const, coveredFromDate: "2026-09-01", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 };
	let paneWidth = 500;
	let reads = 0;
	let releaseFacets!: (result: CatalogLibraryIndexesResult) => void;
	let rejectFacets!: (error: Error) => void;
	const facetsPromise = new Promise<CatalogLibraryIndexesResult>((resolve, reject) => { releaseFacets = resolve; rejectFacets = reject; });
	let releaseTags!: () => void;
	const tagPromise = new Promise<void>(resolve => { releaseTags = resolve; });
	const snapshot = { revision: 1, status: "ready", displayByKey: new Map<string, string>(), suggestions: [] };
	const view = Object.create(KnomoView.prototype) as {
		toggleSidebar(): void; ensureSidebarIndexes(): Promise<void>; renderTags(): void; renderPublishedSidebarTags(): void;
		libraryIndexRequest: Promise<void> | null; trashViewClosed: boolean;
		refreshCatalogLibraryIndexes(): Promise<void>; updateSidebarDailyScope(scope: string | null): void;
		updateCatalogProgress(coverage: CatalogLibraryIndexesResult["coverage"]): void;
		updateCurrentLayout(): void;
	};
	Object.assign(view, {
		containerEl: { win: dom.window, ownerDocument: dom.window.document, isShown: () => true,
			getBoundingClientRect: () => ({ width: paneWidth }) }, memoSourceGeneration: 0,
		getDailyNotesStatus: () => ({ enabled: true }),
		catalogStatus: { content: "ready", catalog: "complete", projection: "ready" },
		currentLayout: layout, viewStateController: state, desktopSidebarStateController: sidebar, expandedTagGroups: expanded,
		statsEls: [stats],
		rootEl: tags.parentElement, allTagsEl: tags, trashViewClosed: false, popupState: { scopeMenuOpen: false },
		catalogCoverage: coverage, libraryIndexScope: "Daily", libraryIndexRun: 0,
		libraryIndexSnapshot: { scope: "Daily", revision: 1, value: {
			facets: [{ key: "project/child", label: "Project/Child", count: 2 }],
			summary: { memoCount: 2, tagCount: 1, imageCount: 0, wordCount: 2 },
		} },
		libraryIndexRequest: null, libraryIndexPending: false, syncRecordStatsSource: () => false,
		vaultTagIndex: { getSnapshot: () => snapshot, ensureReady: () => snapshot.status === "ready" ? Promise.resolve() : tagPromise },
		trashMemoController: { ensureLoaded: async () => {} },
		getCatalogReadService: () => ({ getLibraryIndexes: () => { reads++; return facetsPromise; } }),
		syncRootState: () => {}, persistSidebarPreferences: async () => {},
		getRootInnerWidth: () => 500, closeTimeBuoyPicker: () => {}, closeCardMenu: () => {},
	});
	const result: CatalogLibraryIndexesResult = {
		value: { summary: { memoCount: 3, tagCount: 1, imageCount: 0, wordCount: 3 }, facets: [{ key: "project/child", label: "Project/Child", count: 3 }] },
		complete: true, invalidated: false, coverage, catalogRevision: 1,
		lifecycle: { state: "ready", persistent: true, writable: true, reason: null },
	};
	const setIndexes = (value: CatalogLibraryIndexesResult["value"]) => Object.assign(view, {
		libraryIndexSnapshot: value === null ? null : { scope: "Daily", revision: 2, value },
	});
	const renderStats = () => (KnomoView.prototype as unknown as { renderStats(): void }).renderStats.call(view);
	const resize = (width: number) => { paneWidth = width; view.updateCurrentLayout(); };
	return { view, setIndexes, state, expanded, tags, stats, renderStats, resize, snapshot, result, rejectFacets, reads: () => reads, releaseTags, releaseFacets: () => releaseFacets(result), close: () => dom.window.close() };
}

test("首次标签聚合失败退出加载并可通过局部重试恢复", async () => {
	const h = await fixture("desktop-wide");
	try {
		h.setIndexes(null);
		h.view.toggleSidebar();
		assert.equal(h.tags.getAttribute("aria-busy"), "true");
		h.rejectFacets(new Error("read failed"));
		await h.view.libraryIndexRequest;
		assert.equal(h.tags.getAttribute("aria-busy"), null);
		const retry = h.tags.querySelector<HTMLButtonElement>("button");
		assert.ok(retry);
		Object.assign(h.view, { getCatalogReadService: () => ({ getLibraryIndexes: async () => h.result }) });
		retry.click();
		await h.view.libraryIndexRequest;
		assert.equal(h.tags.querySelectorAll("[data-tag-key='project/child']").length, 1);
		assert.equal(h.tags.getAttribute("aria-busy"), null);
	} finally { h.close(); }
});

for (const layout of ["mobile", "desktop-narrow", "desktop-wide"] as const) {
	for (const first of ["waiter", "subscription"] as const) {
		test(`${layout}: cold publication paints once with ${first} first`, async () => {
			const h = await fixture(layout);
			try {
				h.snapshot.status = "building";
				h.view.toggleSidebar();
				const initialTree = h.tags.firstElementChild;
				h.snapshot.displayByKey.set("project/child", "PROJECT/CHILD");
				h.snapshot.revision++;
				h.snapshot.status = "ready";
				if (first === "subscription") h.view.renderPublishedSidebarTags();
				const subscriptionTree = h.tags.firstElementChild;
				h.releaseTags(); await Promise.resolve();
				const publishedTree = h.tags.firstElementChild;
				if (first === "subscription") assert.equal(publishedTree, subscriptionTree);
				assert.notEqual(publishedTree, initialTree);
				assert.equal(h.tags.querySelector("[data-tag-key='project/child'] .knomo-tag-name")?.textContent, "CHILD");
				// 执行订阅帧使用的生产入口，已经绘制的新快照不能再替换 DOM。
				h.view.renderPublishedSidebarTags();
				assert.equal(h.tags.firstElementChild, publishedTree);
				assert.equal(h.reads(), 0);
			} finally { h.close(); }
		});
	}

	test(`${layout}: opening renders ready facets without a new notification and preserves filters on reopen`, async () => {
		const h = await fixture(layout);
		try {
			h.view.renderTags();
			h.tags.replaceChildren();
			h.view.toggleSidebar();
			const firstTree = h.tags.firstElementChild;
			await Promise.resolve();
			assert.equal(h.tags.firstElementChild, firstTree, "已就绪索引返回后不重复构造标签树");
			assert.equal(h.tags.querySelector("[data-tag-key='project/child']")?.getAttribute("aria-pressed"), "true");
			assert.equal(h.tags.querySelector("[data-tag-toggle='project']")?.getAttribute("aria-expanded"), "true");
			assert.equal(h.reads(), 0);
			h.view.toggleSidebar();
			h.setIndexes({ ...h.result.value!, facets: [{ key: "project/child", label: "Project/Child", count: 7 }] });
			h.snapshot.displayByKey.set("project/child", "PROJECT/CHILD");
			h.view.toggleSidebar();
			assert.equal(h.tags.querySelector("[data-tag-key='project/child'] .knomo-tag-name")?.textContent, "CHILD");
			assert.equal(h.tags.querySelector("[data-tag-key='project/child']")?.parentElement?.querySelector(".knomo-tag-count")?.textContent, "7");
			assert.equal(h.state.activeTagKey, "project/child");
			assert.equal(h.expanded.has("project"), true);
			h.releaseTags(); await Promise.resolve();
		} finally { h.close(); }
	});

	test(`${layout}: opening loads missing facets independently and merges reads while tags build`, async () => {
		const h = await fixture(layout);
		try {
			h.setIndexes(null); h.snapshot.status = "building";
			h.view.toggleSidebar();
			assert.equal(h.tags.getAttribute("aria-busy"), "true");
			assert.equal(h.tags.querySelector(".knomo-sidebar-updating"), null, "已有标签后台更新不显示内部阶段");
			assert.ok(h.tags.querySelector(".knomo-muted-text"));
			assert.equal(h.reads(), 1);
			const opening = h.view.ensureSidebarIndexes();
			assert.equal(h.reads(), 1);
			h.releaseFacets(); await h.view.libraryIndexRequest;
			assert.equal(h.tags.querySelectorAll("[data-tag-key='project/child']").length, 1);
			h.snapshot.displayByKey.set("project/child", "PROJECT/CHILD");
			h.snapshot.revision++;
			h.snapshot.status = "ready";
			// 模拟分面完成或订阅先绘制了最新快照，等待完成不得再次替换节点。
			h.view.renderTags();
			const publishedTree = h.tags.firstElementChild;
			h.releaseTags(); await opening;
			assert.equal(h.tags.firstElementChild, publishedTree, "最新快照已经绘制时不补绘");
			assert.equal(h.tags.querySelector("[data-tag-key='project/child'] .knomo-tag-name")?.textContent, "CHILD");
			assert.equal(h.tags.hasAttribute("aria-busy"), false);
		} finally { h.close(); }
	});

	test(`${layout}: partial and complete progress leave old statistics and tags untouched`, async () => {
		const h = await fixture(layout);
		try {
			h.view.toggleSidebar();
			const first = h.tags.firstElementChild;
			const metrics = Array.from(h.stats.querySelectorAll(".knomo-stat"));
			const before = h.stats.textContent;
			const refresh = h.view.refreshCatalogLibraryIndexes();
			h.view.updateCatalogProgress({ ...h.result.coverage, kind: "partial", pendingFileCount: 1 });
			h.view.updateCatalogProgress(h.result.coverage);
			assert.equal(h.tags.firstElementChild, first);
			assert.equal(h.stats.textContent, before);
			assert.equal(h.stats.querySelector(".knomo-sidebar-updating"), null);
			assert.equal(h.tags.getAttribute("aria-busy"), null);
			assert.equal(h.stats.getAttribute("aria-busy"), null);
			h.releaseFacets(); await refresh;
			await h.view.refreshCatalogLibraryIndexes();
			assert.equal(h.tags.querySelector(".knomo-tag-count")?.textContent, "3");
			assert.equal(h.stats.querySelector(".knomo-stat-value")?.textContent, "3");
			assert.equal(h.tags.querySelector("[data-tag-key='project/child']")?.getAttribute("aria-pressed"), "true");
			metrics.forEach((metric, index) => assert.equal(h.stats.querySelectorAll(".knomo-stat")[index], metric));
		} finally { h.close(); }
	});

	test(`${layout}: unchanged refresh preserves tag nodes and reacts to selection, counts and loading`, async () => {
		const h = await fixture(layout);
		try {
			h.view.toggleSidebar();
			const first = h.tags.firstElementChild;
			h.view.renderTags();
			assert.equal(h.tags.firstElementChild, first, "分页或 UI 刷新不能重建未变化的标签树");
			h.state.activeTagKey = null;
			h.view.renderTags();
			assert.equal(h.tags.querySelector("[data-tag-key='project/child']")?.getAttribute("aria-pressed"), "false");
			h.expanded.delete("project");
			h.view.renderTags();
			assert.equal(h.tags.querySelector("[data-tag-toggle='project']")?.getAttribute("aria-expanded"), "false");
			h.setIndexes({ ...h.result.value!, facets: [{ key: "project/child", label: "Project/Child", count: 9 }] });
			h.view.renderTags();
			assert.equal(h.tags.querySelector(".knomo-tag-count")?.textContent, "9");
			assert.equal(h.tags.getAttribute("aria-busy"), null);
			h.view.renderTags();
			assert.equal(h.tags.hasAttribute("aria-busy"), false);
		} finally { h.close(); }
	});

	test(`${layout}: statistics update values and loading without replacing metric nodes`, async () => {
		const h = await fixture(layout);
		try {
			h.view.toggleSidebar();
			h.renderStats();
			const metrics = Array.from(h.stats.querySelectorAll(".knomo-stat"));
			h.renderStats();
			metrics.forEach((metric, index) => assert.equal(h.stats.querySelectorAll(".knomo-stat")[index], metric));
			h.setIndexes({ ...h.result.value!, summary: { memoCount: 5, tagCount: 2, imageCount: 4, wordCount: 10 } });
			h.renderStats();
			assert.deepEqual(Array.from(h.stats.querySelectorAll(".knomo-stat-value"), node => node.textContent), ["5", "2", "4"]);
			assert.equal(h.stats.querySelector(".knomo-sidebar-updating"), null);
			assert.equal(h.stats.getAttribute("aria-busy"), null);
			h.renderStats();
			assert.equal(h.stats.hasAttribute("aria-busy"), false);
			metrics.forEach((metric, index) => assert.equal(h.stats.querySelectorAll(".knomo-stat")[index], metric));
		} finally { h.close(); }
	});
}

test("移动抽屉关闭时预取不改 DOM，展开只补画一份可用快照", async () => {
	const h = await fixture("mobile");
	try {
		h.view.toggleSidebar();
		const metrics = h.stats.firstElementChild, tags = h.tags.firstElementChild;
		h.view.toggleSidebar();
		const pending = h.view.refreshCatalogLibraryIndexes();
		h.releaseFacets();
		await pending;
		assert.equal(h.stats.querySelector(".knomo-stat-value")?.textContent, "2");
		assert.equal(h.tags.firstElementChild, tags);
		h.view.toggleSidebar();
		const published = h.tags.firstElementChild;
		await h.view.ensureSidebarIndexes();
		assert.notEqual(published, tags);
		assert.equal(h.tags.firstElementChild, published);
		assert.equal(h.stats.firstElementChild, metrics);
		assert.equal(h.stats.querySelector(".knomo-stat-value")?.textContent, "3");
		assert.equal(h.reads(), 1);
	} finally { h.close(); }
});

test("窄分栏拉宽时用已有快照同时补画统计和标签", async t => {
	for (const opened of [false, true]) await t.test(opened ? "抽屉留有旧值" : "抽屉从未打开", async () => {
		const h = await fixture("desktop-narrow");
		try {
			if (opened) {
				h.view.toggleSidebar();
				h.view.toggleSidebar();
			}
			const initialMetric = h.stats.firstElementChild, initialTags = h.tags.firstElementChild;
			const pending = h.view.refreshCatalogLibraryIndexes();
			h.releaseFacets();
			await pending;
			assert.equal(h.stats.querySelector(".knomo-stat-value")?.textContent, opened ? "2" : undefined);
			assert.equal(h.tags.firstElementChild, initialTags);
			h.resize(900);
			const metrics = h.stats.firstElementChild, tags = h.tags.firstElementChild;
			assert.equal(h.stats.querySelector(".knomo-stat-value")?.textContent, "3");
			assert.equal(h.tags.querySelector(".knomo-tag-count")?.textContent, "3");
			assert.equal(h.tags.querySelector("[data-tag-key='project/child']")?.getAttribute("aria-pressed"), "true");
			if (opened) assert.equal(metrics, initialMetric);
			h.resize(1000);
			assert.equal(h.stats.firstElementChild, metrics);
			assert.equal(h.tags.firstElementChild, tags);
			assert.equal(h.reads(), 1, "拉宽直接复用已发布的快照");
		} finally { h.close(); }
	});
});

test("Daily 范围暂时未知时显示静态占位，重新确认同范围时恢复旧快照", async () => {
	const h = await fixture("desktop-wide");
	try {
		h.view.toggleSidebar();
		h.view.updateSidebarDailyScope(null);
		assert.equal(h.stats.querySelector(".knomo-stat-value")?.textContent, "—");
		assert.equal(h.stats.getAttribute("aria-busy"), null);
		assert.equal(h.tags.querySelector("[data-tag-key]"), null);
		await h.view.refreshCatalogLibraryIndexes();
		assert.equal(h.reads(), 0);
		h.view.updateSidebarDailyScope("Daily");
		assert.equal(h.stats.querySelector(".knomo-stat-value")?.textContent, "2");
		assert.equal(h.tags.querySelector("[data-tag-key='project/child']")?.getAttribute("aria-pressed"), "true");
	} finally { h.close(); }
});

for (const layout of ["mobile", "desktop-narrow", "desktop-wide"] as const) {
	for (const action of ["close", "destroy"] as const) {
		test(`${layout}: late sidebar tag readiness does not repaint after ${action}`, async () => {
			const h = await fixture(layout);
			try {
				h.snapshot.status = "building";
				h.view.toggleSidebar();
				const pending = h.view.ensureSidebarIndexes();
				if (action === "close") h.view.toggleSidebar(); else h.view.trashViewClosed = true;
				h.tags.textContent = "retained";
				h.snapshot.revision++;
				h.releaseTags(); await pending;
				h.view.renderPublishedSidebarTags();
				assert.equal(h.tags.textContent, "retained");
			} finally { h.close(); }
		});
	}
}
