import test from "node:test";
import assert from "node:assert/strict";
import { createCardMemo as makeMemo } from "./helpers/memoCardFixture";

import { createCatalogCapabilities, createResolvedMemoCapabilities } from "../src/services/MemoCapabilityModel";
import type { MemoViewItem } from "../src/types/memoView";
import type { MemoCardPreview } from "../src/ui/MemoCardPreview";
import { ensureObsidianStub } from "./helpers/obsidianStub";
import { createRecentTimeFlowContext, getRecentMemoPresentation } from "../src/ui/RecentTimeFlowPresentation";
import { KnomoCardFlowBatcher, runCardFlowBatch } from "../src/ui/KnomoCardFlow";
import { MemoCardImageCache } from "../src/ui/KnomoCardImages";
import { createReferenceMemo } from "./helpers/referenceMemo";

test("查看那一天只出现在随机批次卡片，整日详情沿用普通 Daily 打开行为", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	for (const randomCard of [true, false]) {
		const root = new TestElement("div"), memo = createReferenceMemo();
		renderKnomoMemoCard(root.asHtml(), memo, {
			generation: 1, renderIndex: 0, includeActions: true, randomCard, activeMenuMemoId: memo.id,
			formatDisplayTime: value => value, getMarkdownPriority: () => "normal", getMemoCardPreview: item => ({ text: item.contentSnapshot, images: [] }),
			queueMemoMarkdown: () => {}, renderMemoCardImages: () => {}, queueSourceReferenceMarkdown: () => {},
		});
		const action = root.find("[data-memo-action='view-day']");
		assert.equal(action !== null, randomCard);
		if (action) { assert.equal(action.getText(), "View this day"); assert.equal(action.getAttr("role"), "menuitem"); }
		assert.ok(root.find("[data-memo-action='open-daily']"));
		assert.equal(root.find("[data-memo-time-open='daily']")?.getAttr("data-random-reunion-card"), randomCard ? "true" : null);
	}
});

test("引用和复制链接使用固定简洁文案，有无自身锚点均与无障碍名称一致", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const { translate } = await import("../src/i18n");
	for (const anchor of [null, "own-anchor"]) {
		const root = new TestElement("div"), memo = createReferenceMemo(anchor);
		renderKnomoMemoCard(root.asHtml(), memo, {
			generation: 1, renderIndex: 0, includeActions: true, randomCard: false, activeMenuMemoId: memo.id,
			formatDisplayTime: value => value, getMarkdownPriority: () => "normal", getMemoCardPreview: item => ({ text: item.contentSnapshot, images: [] }),
			queueMemoMarkdown: () => {}, renderMemoCardImages: () => {}, queueSourceReferenceMarkdown: () => {},
		});
		for (const action of ["reference", "copy-link"] as const) {
			const button = root.find(`[data-memo-action='${action}']`)!;
			const label = action === "reference" ? "Reference" : "Copy link";
			assert.equal(button.getText(), label);
			assert.equal(button.getAttr("aria-label"), null);
			assert.equal(button.getAttr("title"), null);
		}
	}
	assert.equal(translate("zh-CN", "card.reference"), "引用");
	assert.equal(translate("zh-CN", "card.copyLink"), "复制链接");
	assert.equal(translate("zh-CN", "notice.copiedLink"), "已复制链接");
});

test("真实卡片时间按钮保留 Daily 操作，近三天只显示墙上分钟与装饰图标", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	for (let hour = 0; hour < 24; hour++) {
		const root = new TestElement("div");
		const time = `${String(hour).padStart(2, "0")}:34:56`;
		const memo = makeMemo({ catalog: { observation: { logicalDate: "2026-09-10", time } } as NonNullable<MemoViewItem["catalog"]> });
		const context = createRecentTimeFlowContext(new Date(2026, 8, 10), true, new Set());
		renderKnomoMemoCard(root.asHtml(), memo, {
			generation: 1, renderIndex: 0, includeActions: false, randomCard: false, activeMenuMemoId: null,
			timePresentation: getRecentMemoPresentation(memo, context).time,
			formatDisplayTime: (value) => value, getMarkdownPriority: () => "normal",
			getMemoCardPreview: () => ({ text: "memo", images: [] }), queueMemoMarkdown: () => {},
			renderMemoCardImages: () => {}, queueSourceReferenceMarkdown: () => {},
		});
		const button = root.find("[data-memo-time-open='daily']");
		assert.equal(button?.getText(), time.slice(0, 5));
		assert.equal(button?.getAttr("data-memo-id"), memo.id);
		assert.equal(root.find(".knomo-recent-time-icon")?.getAttr("data-icon"), `knomo-clock-${hour % 12}`);
		assert.equal(root.find(".knomo-recent-time-icon")?.getAttr("aria-hidden"), "true");
	}
});

test("拾星卡片保留 Daily 分钟或秒精度，只有记录时间可打开同一 Daily", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const { createFavoriteTimeContext, getFavoriteTimePresentation } = await import("../src/ui/FavoritePresentation");
	const { translate } = await import("../src/i18n");
	const context = { ...createFavoriteTimeContext(new Date(2026, 10, 30)), timeZone: "Asia/Shanghai" };
	assert.equal(translate("zh-CN", "favorite.recordedDate", { date: "10-16" }), "记录于 10-16");
	assert.equal(translate("zh-CN", "favorite.starredDate", { date: "02-03" }), "拾星于 02-03");
	for (const [time, starredAt, shown, auxiliaryStarredDate, auxiliaryDailyDate] of [
		["09:00", "2026-02-02T16:10:00.987Z", "2026-02-03 00:10:00", "02-03", "10-16"],
		["09:00:08", "2026-12-31T16:10:00.001Z", "2027-01-01 00:10:00", "2027-01-01", "2026-10-16"],
	]) {
		const memo = createReferenceMemo("star-anchor");
		memo.catalog = { ...memo.catalog!, observation: { ...memo.catalog!.observation, time },
			favorite: { favoriteId: "favorite", starredAt } };
		for (const sort of ["note", "starred"] as const) {
			const root = new TestElement("div");
			renderKnomoMemoCard(root.asHtml(), memo, {
				generation: 1, renderIndex: 0, includeActions: true, randomCard: false, activeMenuMemoId: memo.id,
				favoriteTime: getFavoriteTimePresentation(memo, sort, context),
				formatDisplayTime: value => value, getMarkdownPriority: () => "normal",
				getMemoCardPreview: () => ({ text: "memo", images: [] }), queueMemoMarkdown: () => {},
				renderMemoCardImages: () => {}, queueSourceReferenceMarkdown: () => {},
			});
			const button = root.findAll("[data-memo-time-open='daily']");
			assert.equal(button.length, 1);
			assert.equal(button[0].getAttr("data-memo-id"), memo.id);
			assert.equal(button[0].getAttr("aria-label"), "Open daily note for 2026-10-16");
			assert.equal(button[0].getText(), sort === "note" ? `2026-10-16 ${time}` : `Recorded ${auxiliaryDailyDate}`);
			assert.equal(root.find(".knomo-card-favorite-primary")?.getText(), sort === "note" ? `2026-10-16 ${time}` : shown);
			if (sort === "note") assert.equal(root.find(".knomo-card-favorite-secondary")?.getText(), `Starred ${auxiliaryStarredDate}`);
			assert.ok(root.find("[data-memo-action='open-daily']"));
		}
	}
	const dst = { ...context, timeZone: "America/New_York" };
	const memo = createReferenceMemo();
	for (const instant of ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]) {
		memo.catalog = { ...memo.catalog!, favorite: { favoriteId: "favorite", starredAt: instant } };
		assert.equal(getFavoriteTimePresentation(memo, "starred", dst)?.primary, "2026-11-01 01:30:00");
	}
});

test("View 真实追加序列跨批次只在卡片到达时输出 Header 与历史分界", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const root = new TestElement("div");
	const context = createRecentTimeFlowContext(new Date(2026, 8, 10), true, new Set());
	const { RecentTimeFlowDecorations } = await import("../src/ui/RecentTimeFlowPresentation");
	const view = Object.create(KnomoView.prototype) as {
		cardFlowEl: HTMLElement; recentDecorations: InstanceType<typeof RecentTimeFlowDecorations>;
		renderedCardMemos: Map<string, MemoViewItem>;
		renderMemoCard: (memo: MemoViewItem, generation: number, index: number) => void;
		renderMemoCardInContainer: (container: HTMLElement, memo: MemoViewItem) => void;
	};
	Object.assign(view, { viewStateController: { activeNav: "all" } });
	view.cardFlowEl = root.asHtml();
	view.recentDecorations = new RecentTimeFlowDecorations(context);
	view.renderedCardMemos = new Map();
	view.renderMemoCardInContainer = (container, memo) => { container.createEl("article", { text: memo.id }); };
	const memos = ["2026-09-10", "2026-09-10", "2026-09-09", "2026-09-07"].map((logicalDate, i) => makeMemo({ id: `memo-${i}`, catalog: { observation: { logicalDate, time: "12:34" } } as NonNullable<MemoViewItem["catalog"]> }));
	const batcher = new KnomoCardFlowBatcher();
	const render = (batch: ReturnType<typeof batcher.start>) => runCardFlowBatch({
		batch, generation: 1, hasRenderTarget: true, isCurrentGeneration: () => true,
		removeSentinel: () => {}, cancelBatch: () => {}, completeBatch: (value) => batcher.completeBatch(value),
		renderItem: (item) => view.renderMemoCard(item.memo, 1, item.renderIndex),
	});
	render(batcher.start(memos, "memo", 1));
	assert.equal(root.findAll(".knomo-recent-flow-date").length, 1);
	assert.equal(root.findAll(".knomo-recent-flow-history").length, 0);
	render(batcher.beginNextBatch(2));
	assert.equal(root.findAll(".knomo-recent-flow-date").length, 2);
	assert.equal(root.findAll(".knomo-recent-flow-history").length, 0);
	render(batcher.beginNextBatch(1));
	assert.equal(root.findAll(".knomo-recent-flow-history").length, 1);
	assert.equal(root.getText(), "Today Thu, Sep 10memo-0memo-1Yesterday Wed, Sep 9memo-2More Ripples in Timememo-3");
	assert.equal(root.find(".knomo-recent-flow-relative")?.getText(), "Today");
	assert.equal(root.find(".knomo-recent-flow-calendar")?.getText(), " Thu, Sep 10");
});

test("adds is-cjk-content to long Chinese memo cards", async () => {
	const { card, queued, content } = await renderMemoCard("## 标题\n这是一段**中文 Memo**，包含[[页面|内部链接]]和 #标签，用来验证卡片级判断。");

	assert.equal(card.hasClass("is-cjk-content"), true);
	assert.equal(queued?.container, content?.asHtml());
});

test("View 完整同步删除与置顶组内最后卡片后移除空装饰，窗口替换重新分组", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const previousHTMLElement = globalThis.HTMLElement;
	globalThis.HTMLElement = TestElement as unknown as typeof HTMLElement;
	try {
		const root = new TestElement("div");
		const context = createRecentTimeFlowContext(new Date(2026, 8, 10), true, new Set());
		const { RecentTimeFlowDecorations } = await import("../src/ui/RecentTimeFlowPresentation");
		const view = Object.create(KnomoView.prototype);
		const render = (container: HTMLElement, memo: MemoViewItem) => {
			const card = container.createEl("article", { cls: "knomo-card", text: memo.id });
			card.setAttr("data-memo-render-key", memo.id);
			card.setAttr("data-time-presentation", JSON.stringify(getRecentMemoPresentation(memo, context).time));
			return card;
		};
		Object.assign(view, { cardFlowEl: root.asHtml(), containerEl: { win: {} }, renderedCardMemos: new Map(),
			viewStateController: { activeNav: "all" },
			cardImageCache: new MemoCardImageCache(),
			settingsService: { getSettings: () => ({ timeBuoyEnabled: false }) },
			isDefaultListState: () => true,
			memoMarkdownRenderer: { releaseCard: () => {} },
			cardFlowCoordinator: { generation: 1, clearMobileBatchContinuation: () => {}, removeSentinel: () => {}, getPendingVisibleCount: () => null, syncBatch: () => {} },
			prepareRecentTimeFlow: () => { view.recentTimeFlowContext = context; view.recentDecorations = new RecentTimeFlowDecorations(context); },
			getInitialCardBatchSize: () => 10, renderCardForMode: render,
			replaceMemoCard: (old: TestElement, _previous: MemoViewItem, memo: MemoViewItem) => { old.remove(); return render(root.asHtml(), memo); },
			removeCardImageTargets: () => {}, renderTimeBuoyIntro: () => null, renderCardFlowSentinelIfNeeded: () => {},
			renderCardFlowHeaders: () => [],
			renderHistoryLoadMore: () => {}, syncCardMenuState: () => {}, restorePendingCardFlowScrollTop: () => {},
		});
		const recent = makeMemo({ id: "today", catalog: { observation: { logicalDate: "2026-09-10", time: "12:34" },
			observationHandle: { sourcePath: "Daily/2026-09-10.md", sourceRevision: "recent-revision", startLine: 0, endLine: 0, rawBlockHash: "recent-block" } } as NonNullable<MemoViewItem["catalog"]> });
		const old = makeMemo({ id: "old", catalog: { observation: { logicalDate: "2026-09-01", time: "12:34" },
			observationHandle: { sourcePath: "Daily/2026-09-01.md", sourceRevision: "old-revision", startLine: 0, endLine: 0, rawBlockHash: "old-block" } } as NonNullable<MemoViewItem["catalog"]> });
		const sync = (memos: MemoViewItem[]) => view.syncCardFlowPresentation({ type: "items", mode: "memo", headers: [], memos }, null);
		sync([recent]);
		const existingRecentCard = root.find("article");
		sync([recent, old]);
		assert.equal(root.find("article"), existingRecentCard);
		assert.equal(root.findAll(".knomo-recent-flow-history").length, 1);
		sync([recent]);
		assert.equal(root.findAll(".knomo-recent-flow-history").length, 0);
		sync([old]);
		assert.equal(root.findAll(".knomo-recent-flow-date").length, 0);
		sync([recent, old]);
		(context.pinnedKeys as Set<string>).add("old");
		sync([old, recent]);
		assert.equal(root.findAll(".knomo-recent-flow-history").length, 0);
		context.enabled = false;
		sync([old, recent]);
		assert.equal(root.findAll(".knomo-recent-flow-decoration").length, 0);
	} finally { globalThis.HTMLElement = previousHTMLElement; }
});

test("adds is-cjk-content when Chinese text includes a few English technical words", async () => {
	const { card } = await renderMemoCard("今天排查 MarkdownRenderer render queue 的表现，确认中文正文仍然应该两端对齐。");

	assert.equal(card.hasClass("is-cjk-content"), true);
});

test("does not add is-cjk-content to English memo cards", async () => {
	const { card } = await renderMemoCard("This memo is mostly English with MarkdownRenderer, CSS, and several technical notes.");

	assert.equal(card.hasClass("is-cjk-content"), false);
});

test("does not add is-cjk-content to short Chinese memo cards below the threshold", async () => {
	const { card } = await renderMemoCard("中文太短");

	assert.equal(card.hasClass("is-cjk-content"), false);
});

test("memo card body queues preview text instead of the raw content snapshot", async () => {
	const { queued } = await renderMemoCard("raw ![[image.png]]", {
		text: "raw",
		images: [
			{
				raw: "![[image.png]]",
				path: "image.png",
				isRemote: false,
				unresolved: true,
			},
		],
	});

	assert.equal(queued?.previewText, "raw");
});

test("image-only memo cards do not render an empty card content container", async () => {
	const { body, content, images } = await renderMemoCard("![[image.png]]", {
		text: "",
		images: [
			{
				raw: "![[image.png]]",
				path: "image.png",
				isRemote: false,
				unresolved: true,
			},
		],
	});

	assert.notEqual(body, null);
	assert.equal(content, null);
	assert.notEqual(images, null);
});

test("memo card action menu includes open daily in the requested order", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const root = new TestElement("div");

	renderKnomoMemoCard(root.asHtml(), makeMemo(), {
		generation: 7,
		renderIndex: 0,
		includeActions: true,
		randomCard: false,
		activeMenuMemoId: "memo-1",
		formatDisplayTime: (value) => value,
		getMarkdownPriority: () => "normal" as const,
		getMemoCardPreview: (memo) => ({ text: memo.contentSnapshot, images: [] }),
		queueMemoMarkdown: () => undefined,
		renderMemoCardImages: () => undefined,
		queueSourceReferenceMarkdown: () => undefined,
	});

	const actions = root.findAll("[data-memo-action]");
	assert.deepEqual(actions.map((action) => action.getAttr("data-memo-action")), [
		"reference",
		"edit",
		"share-image",
		"copy-text",
		"open-daily",
		"copy-link",
		"delete",
	]);
	assert.equal(root.find("[data-memo-action='open-daily']")?.getText(), "Open daily note");
	assert.deepEqual(actions.map((action) => action.getAttr("data-menu-section")), [
		"knomo-card-primary", "knomo-card-primary", "knomo-card-primary", "knomo-card-primary",
		"knomo-card-navigation", "knomo-card-navigation", "knomo-card-danger",
	]);
	assert.equal(root.find(".knomo-card-word-count")?.getText(), "Words: 1");
	assert.deepEqual(root.findAll(".knomo-card-menu-separator").map(separator => [
		separator.getAttr("role"), separator.getAttr("data-before-section"),
	]), [
		["separator", "knomo-card-navigation"],
		["separator", "knomo-card-danger"],
		["separator", "knomo-card-info"],
	]);
	assert.deepEqual(actions.map((action) => action.find(".knomo-menu-icon")?.getAttr("data-icon")), [
		"message-square-quote", "pencil", "share", "copy", "calendar-days", "link", "trash-2",
	]);
	assert.ok(actions.every((action) => action.find(".knomo-menu-icon")?.getAttr("aria-hidden") === "true"));
	assert.ok(actions.every((action) => action.getAttr("aria-label") === null && action.getAttr("title") === null));
	assert.equal(root.find(".knomo-card-word-count")?.find(".knomo-menu-icon")?.getAttr("data-icon"), "text");
	assert.equal(root.find(".knomo-card-word-count")?.getAttr("tabindex"), null);
	assert.equal(root.find(".knomo-card-actions")?.getText().endsWith("DeleteWords: 1"), true);
	const card = root.find("article");
	assert.equal(card?.getAttr("data-memo-card-open"), null);
	assert.equal(card?.getAttr("tabindex"), null);
	const timeButton = root.find("[data-memo-time-open='daily']");
	assert.equal(timeButton?.getText(), "2026-06-02T00:00:00+08:00");
	assert.equal(timeButton?.getAttr("aria-label"), "Open daily note");
	assert.equal(timeButton?.getAttr("data-memo-id"), "memo-1");
	assert.equal(timeButton?.getAttr("data-random-reunion-card"), null);
});

test("普通卡片时间使用 observation 分钟精度，不读取旧创建时间或 instant formatter", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const { formatMemoDisplayTime } = await import("../src/ui/MemoDisplayFormatters");
	const root = new TestElement("div");

	renderKnomoMemoCard(root.asHtml(), makeMemo({
		createdAt: "2026-06-02T12:34:56.789+08:00",
		catalog: { observation: { logicalDate: "2026-06-03", time: "12:34" } } as never,
	}), {
		generation: 7,
		renderIndex: 0,
		includeActions: false,
		randomCard: false,
		activeMenuMemoId: null,
		formatDisplayTime: formatMemoDisplayTime,
		getMarkdownPriority: () => "normal" as const,
		getMemoCardPreview: (memo) => ({ text: memo.contentSnapshot, images: [] }),
		queueMemoMarkdown: () => undefined,
		renderMemoCardImages: () => undefined,
		queueSourceReferenceMarkdown: () => undefined,
	});

	assert.equal(root.find("[data-memo-time-open='daily']")?.getText(), "2026-06-03 12:34");
});

test("memo card menu keeps Markdown actions available with Catalog capabilities", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const root = new TestElement("div");
	const capabilities = makeCapabilities();

	renderKnomoMemoCard(root.asHtml(), makeMemo({
		catalog: { capabilities, observation: { logicalDate: "2026-06-02", time: "12:34" } } as never,
	}), {
		generation: 7,
		renderIndex: 0,
		includeActions: true,
		randomCard: false,
		activeMenuMemoId: "memo-1",
		formatDisplayTime: (value) => value,
		getMarkdownPriority: () => "normal" as const,
		getMemoCardPreview: (memo) => ({ text: memo.contentSnapshot, images: [] }),
		queueMemoMarkdown: () => undefined,
		renderMemoCardImages: () => undefined,
		queueSourceReferenceMarkdown: () => undefined,
	});

	const menu = root.find(".knomo-card-menu");
	assert.equal(menu?.getAttr("aria-label"), "More actions");
	assert.equal(menu?.getAttr("aria-disabled"), null);
	assert.equal(menu?.getAttr("title"), null);
	assert.equal(menu?.getAttr("data-action"), "toggle-card-menu");
	assert.notEqual(root.find(".knomo-card-actions"), null);
	assert.equal(root.find("article")?.hasClass("is-menu-open"), true);
});

test("random memo card marks the time opener without rendering a manual review action", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const root = new TestElement("div");

	renderKnomoMemoCard(root.asHtml(), makeMemo({ id: "random-1" }), {
		generation: 7,
		renderIndex: 0,
		includeActions: true,
		randomCard: true,
		activeMenuMemoId: null,
		formatDisplayTime: (value) => value,
		getMarkdownPriority: () => "normal" as const,
		getMemoCardPreview: (memo) => ({ text: memo.contentSnapshot, images: [] }),
		queueMemoMarkdown: () => undefined,
		renderMemoCardImages: () => undefined,
		queueSourceReferenceMarkdown: () => undefined,
	});

	const card = root.find("article");
	const timeButton = root.find("[data-memo-time-open='daily']");
	assert.equal(card?.getAttr("data-random-reunion-card"), null);
	assert.equal(timeButton?.getAttr("data-memo-id"), "random-1");
	assert.equal(timeButton?.getAttr("data-random-reunion-card"), "true");
	assert.equal(root.find("[data-memo-action='mark-reviewed']"), null);
});

test("renders Time buoy card states with the project icon and a today wave without a manual review action", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const { KNOMO_TIME_BUOY_ICON } = await import("../src/icons");
	const renderState = (status: "today" | "upcoming" | "past"): TestElement => {
		const root = new TestElement("div");
		renderKnomoMemoCard(root.asHtml(), makeMemo(), {
			generation: 7,
			renderIndex: 0,
			includeActions: true,
			randomCard: false,
			timeBuoy: { status, label: `Time buoy ${status}` },
			activeMenuMemoId: "memo-1",
			formatDisplayTime: (value) => value,
			getMarkdownPriority: () => "normal" as const,
			getMemoCardPreview: (memo) => ({ text: memo.contentSnapshot, images: [] }),
			queueMemoMarkdown: () => undefined,
			renderMemoCardImages: () => undefined,
			queueSourceReferenceMarkdown: () => undefined,
		});
		return root;
	};

	const today = renderState("today");
	const upcoming = renderState("upcoming");
	const past = renderState("past");
	for (const root of [today, upcoming, past]) {
		assert.notEqual(root.find("[data-memo-action='edit']"), null);
		assert.equal(root.find("[data-memo-action='mark-reviewed']"), null);
	}
	const indicator = today.find("[data-time-buoy-card='true']");
	assert.equal(indicator?.getAttr("data-icon"), KNOMO_TIME_BUOY_ICON);
	assert.equal(indicator?.getAttr("role"), "img");
	assert.equal(indicator?.getAttr("aria-label"), "Time buoy today");
	assert.equal(today.find("article")?.hasClass("is-time-buoy-today"), true);
	assert.notEqual(today.find(".knomo-card-time-buoy-wave"), null);
	assert.equal(upcoming.find("article")?.hasClass("is-time-buoy-upcoming"), true);
	assert.equal(upcoming.find(".knomo-card-time-buoy-wave"), null);
	assert.equal(past.find("article")?.hasClass("is-time-buoy-past"), true);
	assert.equal(past.find(".knomo-card-time-buoy-wave"), null);
});

test("灯标保留时间精度和读屏名称，合并态同时显示灯塔和浮标并沿用灯标光效", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	for (const status of [undefined, "today", "upcoming", "past"] as const) for (const time of ["08:30", "08:30:45"]) {
		const root = new TestElement("div"), memo = createReferenceMemo();
		memo.catalog!.observation.time = time;
		renderKnomoMemoCard(root.asHtml(), memo, {
			generation: 1, renderIndex: 0, includeActions: true, randomCard: false, activeMenuMemoId: memo.id,
			beacon: { selection: 7, top: true }, timePresentation: { mode: "full" },
			timeBuoy: status ? { status, label: "Time buoy " + status } : undefined,
			formatDisplayTime: value => value, getMarkdownPriority: () => "normal",
			getMemoCardPreview: item => ({ text: item.contentSnapshot, images: [] }), queueMemoMarkdown: () => {},
			renderMemoCardImages: () => {}, queueSourceReferenceMarkdown: () => {},
		});
		assert.equal(root.find("article")?.hasClass("has-beacon"), true);
		assert.equal(root.findAll(".knomo-card-beacon-decoration").length, 1);
		assert.equal(root.findAll(".knomo-card-beacon-sweep").length, 1);
		assert.equal(root.find(".knomo-card-beacon-decoration")?.getAttr("aria-hidden"), "true");
		assert.equal(root.findAll(".knomo-card-time-buoy-wave").length, 0);
		assert.equal(root.findAll(".knomo-card-time-buoy").length, Number(status !== undefined));
		assert.equal(root.findAll(".knomo-card-beacon-tower").length, 1);
		assert.equal(root.find(".knomo-card-beacon-tower")?.getAttr("focusable"), "false");
		assert.equal(root.find(".knomo-card-beacon-tower")?.getAttr("tabindex"), null);
		if (status !== undefined) {
			assert.equal(root.find(".knomo-card-time-buoy")?.getAttr("aria-label"), `Time buoy ${status}`);
		}
		assert.equal(root.find(".knomo-visually-hidden")?.getText(), "Beacon");
		assert.equal(root.find("[data-memo-action='set-beacon']"), null);
		assert.equal(root.find("[data-memo-action='remove-beacon']")?.getAttr("data-beacon-selection"), "7");
		assert.match(root.find(".knomo-card-time")?.getText() ?? "", new RegExp(time + "$"));
		assert.ok(root.find("[data-memo-action='edit']"));
		assert.ok(root.find(".knomo-card-body"));
	}
});

test("灯标菜单仅接纳有效 Catalog Memo，筛选卡片只改变操作文案", async () => {
	await ensureObsidianStub();
	const { getMemoCardActions } = await import("../src/ui/KnomoCardMetadata");
	const memo = createReferenceMemo();
	assert.ok(getMemoCardActions(memo).some(item => item.action === "set-beacon"));
	assert.ok(getMemoCardActions(memo, false, false, true).some(item => item.action === "remove-beacon"));
	assert.equal(getMemoCardActions({ ...memo, status: "deleted" }).some(item => item.action.endsWith("beacon")), false);
	assert.equal(getMemoCardActions({ ...memo, catalog: undefined }).some(item => item.action.endsWith("beacon")), false);
	const root = new TestElement("div");
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const card = renderKnomoMemoCard(root.asHtml(), memo, {
		generation: 1, renderIndex: 0, includeActions: true, randomCard: false, activeMenuMemoId: null,
		beacon: { selection: 2, top: false }, formatDisplayTime: value => value, getMarkdownPriority: () => "normal",
		getMemoCardPreview: item => ({ text: item.contentSnapshot, images: [] }), queueMemoMarkdown: () => {},
		renderMemoCardImages: () => {}, queueSourceReferenceMarkdown: () => {},
	});
	assert.equal(root.find("article")?.hasClass("has-beacon"), false);
	assert.equal(root.find(".knomo-card-beacon-decoration"), null);
	assert.equal(root.find(".knomo-card-time-buoy"), null);
	assert.equal(root.find(".knomo-visually-hidden"), null);
	assert.equal(card.getAttr("data-beacon-top"), null);
});

test("trash memo cards expose restore and single-item permanent purge actions", async () => {
	await ensureObsidianStub();
	const { renderKnomoTrashMemoCard } = await import("../src/ui/KnomoCard");
	const { formatMemoDisplayTime, formatOptionalMemoTime } = await import("../src/ui/MemoDisplayFormatters");
	const root = new TestElement("div");

	// 本测试使用本地日历时间，避免依赖运行机器的时区。
	renderKnomoTrashMemoCard(root.asHtml(), makeMemo({
		status: "deleted",
		createdAt: "2026-06-02T12:34:56.789",
		deletedAt: "2026-06-03T00:00:00.123",
		trashItem: {
			rawBlock: "- 12:34:56 memo",
			key: "memo-1:delete-1",
			snapshotId: "memo-1",
			createdAt: "2026-06-02T12:34:56.789",
			deletedAt: "2026-06-03T00:00:00",
			logicalDate: "2026-06-02",
			sourcePath: "Daily/2026-06-02.md",
			section: "Memos",
			content: "memo-1",
			contentHash: "hash-memo-1",
			purgeAllowed: true,
		},
	}), {
		generation: 7,
		renderIndex: 0,
		busyAction: null,
		formatDisplayTime: formatMemoDisplayTime,
		formatOptionalTime: formatOptionalMemoTime,
		getMarkdownPriority: () => "normal" as const,
		getMemoCardPreview: (memo) => ({ text: memo.contentSnapshot, images: [] }),
		queueMemoMarkdown: () => undefined,
		renderMemoCardImages: () => undefined,
	});

	const card = root.find("article");
	assert.equal(card?.getAttr("data-memo-card-open"), null);
	assert.equal(card?.getAttr("data-random-reunion-card"), null);
	assert.equal(card?.getAttr("tabindex"), null);
	assert.equal(root.find("[data-memo-time-open='daily']"), null);
	assert.equal(root.find("[data-trash-action='restore']")?.getText(), "Restore");
	assert.equal(root.find("[data-trash-action='purge']")?.getText(), "Permanently delete");
	assert.equal(root.find(".knomo-card-time")?.getText(), "Created: 2026-06-02 12:34:56");
	assert.equal(root.find(".knomo-card-meta")?.getText(), "Deleted: 2026-06-03 00:00:00");
});

test("Trash 已确认恢复的按钮明确表示重试清理副本", async () => {
	await ensureObsidianStub();
	const { renderKnomoTrashMemoCard } = await import("../src/ui/KnomoCard");
	const root = new TestElement("div");
	renderKnomoTrashMemoCard(root.asHtml(), makeMemo({ status: "deleted" }), {
		generation: 1, renderIndex: 0, busyAction: null, cleanupPending: true,
		formatDisplayTime: value => value, formatOptionalTime: value => value ?? "",
		getMarkdownPriority: () => "normal", getMemoCardPreview: memo => ({ text: memo.contentSnapshot, images: [] }),
		queueMemoMarkdown: () => undefined, renderMemoCardImages: () => undefined,
	});
	assert.equal(root.find("[data-trash-action='restore']")?.getText(), "Retry cleanup");
});

async function renderMemoCard(
	contentSnapshot: string,
	preview?: MemoCardPreview,
): Promise<{
	card: TestElement;
	body: TestElement | null;
	content: TestElement | null;
	images: TestElement | null;
	queued: { container: HTMLElement; memo: MemoViewItem; previewText: string } | null;
}> {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const root = new TestElement("div");
	const memo = makeMemo({ contentSnapshot });
	let queued: { container: HTMLElement; memo: MemoViewItem; previewText: string } | null = null;

	renderKnomoMemoCard(root.asHtml(), memo, {
		generation: 7,
		renderIndex: 0,
		includeActions: false,
		randomCard: false,
		activeMenuMemoId: null,
		formatDisplayTime: (value) => value,
		getMarkdownPriority: () => "normal" as const,
		getMemoCardPreview: (queuedMemo) => preview ?? { text: queuedMemo.contentSnapshot, images: [] },
		queueMemoMarkdown: (queuedMemo, container, _generation, _priority, previewText) => {
			queued = { container, memo: queuedMemo, previewText };
		},
		renderMemoCardImages: (container, _memo, images) => {
			if (images.length > 0) {
				container.createDiv({ cls: "knomo-card-images" });
			}
		},
		queueSourceReferenceMarkdown: () => {
			throw new Error("Unexpected source reference render");
		},
	});

	const card = root.find("article");
	if (card === null) {
		throw new Error("Expected memo card to render");
	}
	return {
		card,
		body: root.find(".knomo-card-body"),
		content: root.find(".knomo-card-content"),
		images: root.find(".knomo-card-images"),
		queued,
	};
}

interface CreateElementOptions {
	cls?: string;
	text?: string;
	attr?: Record<string, string>;
}

class TestElement {
	scrollTop = 0;
	getBoundingClientRect(): DOMRect { return { top: 0, bottom: 0 } as DOMRect; }
	private parent: TestElement | null = null;
	get firstElementChild(): TestElement | null { return this.children[0] ?? null; }
	get nextElementSibling(): TestElement | null {
		return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null;
	}
	instanceOf(): boolean { return true; }
	remove(): void {
		if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
		this.parent = null;
	}
	insertBefore(child: TestElement, before: TestElement | null): void {
		child.remove();
		const index = before ? this.children.indexOf(before) : this.children.length;
		this.children.splice(index, 0, child);
		child.parent = this;
	}
	private readonly children: TestElement[] = [];
	private readonly classes = new Set<string>();
	private readonly attrs = new Map<string, string>();
	hasAttribute(name: string): boolean { return this.attrs.has(name); }
	private text = "";

	constructor(private readonly tagName: string) {}

	asHtml(): HTMLElement {
		return this as unknown as HTMLElement;
	}

	createDiv(options: CreateElementOptions = {}): TestElement {
		return this.createEl("div", options);
	}

	createSpan(options: CreateElementOptions = {}): TestElement {
		return this.createEl("span", options);
	}

	createSvg(tagName: string, options: CreateElementOptions = {}): TestElement {
		return this.createEl(tagName, options);
	}

	createEl(tagName: string, options: CreateElementOptions = {}): TestElement {
		const child = new TestElement(tagName);
		if (options.cls !== undefined) {
			for (const cls of options.cls.split(/\s+/)) {
				if (cls.length > 0) {
					child.addClass(cls);
				}
			}
		}
		if (options.text !== undefined) {
			child.setText(options.text);
		}
		for (const [key, value] of Object.entries(options.attr ?? {})) {
			child.setAttr(key, value);
		}
		this.children.push(child);
		child.parent = this;
		return child;
	}

	setText(value: string): void {
		this.text = value;
	}

	getText(): string {
		return this.text + this.children.map((child) => child.getText()).join("");
	}

	setAttr(key: string, value: string): void {
		this.attrs.set(key, value);
	}

	getAttr(key: string): string | null {
		return this.attrs.get(key) ?? null;
	}

	getAttribute(key: string): string | null { return this.getAttr(key); }

	addClass(cls: string): void {
		this.classes.add(cls);
	}

	hasClass(cls: string): boolean {
		return this.classes.has(cls);
	}

	querySelector(selector: string): TestElement | null {
		const childPrefix = ":scope > ";
		return selector.startsWith(childPrefix)
			? this.children.find(child => child.matches(selector.slice(childPrefix.length))) ?? null
			: this.find(selector);
	}

	find(selector: string): TestElement | null {
		return this.findAll(selector)[0] ?? null;
	}

	findAll(selector: string): TestElement[] {
		const result: TestElement[] = [];
		for (const child of this.children) {
			child.collect(selector, result);
		}
		return result;
	}

	private collect(selector: string, result: TestElement[]): void {
		if (this.matches(selector)) {
			result.push(this);
		}
		for (const child of this.children) {
			child.collect(selector, result);
		}
	}

	private matches(selector: string): boolean {
		if (selector.startsWith(".")) {
			return this.classes.has(selector.slice(1));
		}
		const attrMatch = selector.match(/^\[([^=\]]+)(?:='([^']*)')?\]$/);
		if (attrMatch !== null) {
			const value = this.attrs.get(attrMatch[1]);
			return attrMatch[2] === undefined ? value !== undefined : value === attrMatch[2];
		}
		return this.tagName === selector;
	}
}


function makeCapabilities() {
	return {
		...createResolvedMemoCapabilities(),
		catalog: createCatalogCapabilities({
			kind: "complete",
			coveredFromDate: "2026-06-02",
			pendingFileCount: 0,
			coveredFileCount: 1,
			totalFileCount: 1,
		}),
	};
}

test("来源图标独立于异步 Markdown 容器，菜单统一引用图标", async () => {
	await ensureObsidianStub();
	const { renderKnomoMemoCard } = await import("../src/ui/KnomoCard");
	const root = new TestElement("div");
	let target: HTMLElement | undefined;
	let markdown = "";
	const memo = createReferenceMemo();
	renderKnomoMemoCard(root.asHtml(), memo, {
		generation: 1, renderIndex: 0, includeActions: true, randomCard: false, activeMenuMemoId: memo.id,
		formatDisplayTime: value => value, getMarkdownPriority: () => "normal",
		getMemoCardPreview: item => ({ text: item.contentSnapshot, images: [] }),
		queueMemoMarkdown: () => {}, renderMemoCardImages: () => {},
		queueSourceReferenceMarkdown: (container, text) => { target = container; markdown = text; },
	});
	assert.equal(target, root.find(".knomo-source-reference-content")?.asHtml());
	assert.equal(markdown, "[[Other#^their-anchor|custom alias]]");
	assert.equal(root.find(".knomo-reference-icon")?.getAttr("data-icon"), "message-square-quote");
	assert.ok(root.find(".knomo-reference-icon")?.getAttr("aria-label"));
	assert.equal(root.find("[data-memo-action='reference']")?.find("[data-icon]")?.getAttr("data-icon"), "message-square-quote");
});
