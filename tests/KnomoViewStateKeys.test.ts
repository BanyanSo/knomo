import test from "node:test";
import assert from "node:assert/strict";

import { ensureObsidianStub } from "./helpers/obsidianStub";
import type { SearchSourceContext } from "../src/ui/SearchSourceScope";

test("折叠范围使用已展示结果，搜索请求等待期间维持原列表规则", async () => {
	await ensureObsidianStub();
	const { getCardFlowFoldScope } = await import("../src/ui/KnomoViewStateKeys");
	const { SearchSession } = await import("../src/ui/SearchSession");
	const source: SearchSourceContext = { activeNav: "all", scopeFilter: "all", activeTag: null, activeTagKey: null, recordStatsSearchFilter: null };
	const session = new SearchSession();
	const accept = (scope: SearchSourceContext) => session.commitResult(session.getFilter(), 0, "", { source: scope, sourceFilter: {}, today: new Date() });
	const ordinary = getCardFlowFoldScope(source, null);
	assert.ok(ordinary);
	accept(source);
	session.updateDraft("matching words");
	session.submit();
	session.beginRequest();
	assert.equal(getCardFlowFoldScope(source, session.result), ordinary);
	accept(source);
	assert.equal(getCardFlowFoldScope(source, session.result), null);
	session.updateDraft("");
	session.submit();
	session.beginRequest();
	assert.equal(getCardFlowFoldScope(source, session.result), null);
	accept(source);
	assert.equal(getCardFlowFoldScope(source, session.result), ordinary);
	const tag = getCardFlowFoldScope({ ...source, activeTagKey: "reading" }, null);
	const date = getCardFlowFoldScope({ ...source, scopeFilter: "week" }, null);
	assert.ok(tag && date && new Set([ordinary, tag, date]).size === 3);
	session.toggleShortcut("week");
	accept(source);
	const shortcut = getCardFlowFoldScope(source, session.result);
	assert.ok(shortcut && shortcut !== ordinary);
	assert.equal(getCardFlowFoldScope(source, { ...session.result!, terms: ["literal"] }), null);
	assert.notEqual(getCardFlowFoldScope(source, { ...session.result!, searchDate: { kind: "month-day", fromMonthDay: "12-01", toMonthDay: "12-31" } }), shortcut);
	assert.equal(getCardFlowFoldScope({ ...source, activeTagKey: "different" }, session.result), null);
	session.toggleShortcut("week");
	accept(source);
	assert.equal(getCardFlowFoldScope(source, { ...session.result!, filter: { fromDate: "2026-11-01" } }), ordinary);
	for (const scopeFilter of ["anniversary", "no-tag", "with-image", "with-link", "referenced"] as const) {
		assert.ok(getCardFlowFoldScope({ ...source, scopeFilter }, null));
	}
	for (const type of ["favorites", "range"] as const) {
		assert.ok(getCardFlowFoldScope({ ...source, recordStatsSearchFilter: { type, startDate: "2026-01-01", endDateExclusive: "2026-03-01" } }, null));
	}
	for (const context of [{ ...source, activeNav: "review" as const }, { ...source, scopeFilter: "anniversary" as const },
		{ ...source, scopeFilter: "last-7" as const }]) {
		const day = (toDate: string) => getCardFlowFoldScope(context, { ...session.result!, source: context, filter: { toDate, excludeDate: toDate } });
		assert.ok(day("2026-12-11"));
		assert.notEqual(day("2026-12-11"), day("2026-12-12"));
	}
	assert.ok(getCardFlowFoldScope({ ...source, activeNav: "favorites" }, null));
	for (const nav of ["things", "record-stats", "random", "trash", "shuffleDay", "time-buoy"] as const) {
		assert.equal(getCardFlowFoldScope({ ...source, activeNav: nav }, null), null);
	}
	assert.equal(getCardFlowFoldScope({ ...source, recordStatsSearchFilter: {
		type: "things", startDate: "2026-12-01", endDateExclusive: "2027-01-01",
	} }, null), null);
});

test("结果数字槽从等待到终态即使 count 仍为 null 也改变渲染键", async () => {
	await ensureObsidianStub();
	const { getCardFlowStateKey } = await import("../src/ui/KnomoViewStateKeys");
	const stateKey = (count: number | null, pending: boolean) => getCardFlowStateKey({
		activeNav: "all", recordStatsView: "week", recordStatsSelectedDate: new Date(2026, 10, 11), today: new Date(2026, 10, 11),
		recordStatsSnapshot: { state: "idle", error: null, updating: false, valid: false },
		presentation: { type: "items", mode: "memo", memos: [], headers: [{ type: "result-summary", summary: {
			template: "filterSummary.search", params: { query: "memo" }, count, pending,
		} }] },
	});
	assert.notEqual(stateKey(null, true), stateKey(null, false));
	assert.notEqual(stateKey(null, true), stateKey(900, false));
	assert.notEqual(stateKey(900, false), stateKey(901, false));
});

test("同一批卡片在普通首查完成时刷新等待占位", async () => {
	await ensureObsidianStub();
	const { getCardFlowStateKey } = await import("../src/ui/KnomoViewStateKeys");
	const stateKey = (loading: boolean) => getCardFlowStateKey({
		activeNav: "all", recordStatsView: "week", recordStatsSelectedDate: new Date(), today: new Date(),
		recordStatsSnapshot: { state: "idle", error: null, updating: false, valid: false },
		presentation: { type: "items", mode: "memo", memos: [], headers: [], loading },
	});
	assert.notEqual(stateKey(true), stateKey(false));
});

test("随机工具栏的等待、不可用和数量变化同时进入空态与列表的渲染键", async () => {
	await ensureObsidianStub();
	const { getCardFlowStateKey } = await import("../src/ui/KnomoViewStateKeys");
	for (const type of ["empty", "items"] as const) {
		const stateKey = (count: number | null, pending: boolean) => getCardFlowStateKey({
			activeNav: "random", recordStatsView: "week", recordStatsSelectedDate: new Date(), today: new Date(),
			recordStatsSnapshot: { state: "idle", error: null, updating: false, valid: false },
			presentation: { type, title: "", description: "", mode: "memo", memos: [], headers: [{
				type: "random-toolbar", summary: { template: "list.randomSummary", params: {}, count, pending },
			}] },
		});
		assert.notEqual(stateKey(null, true), stateKey(null, false));
		assert.notEqual(stateKey(null, false), stateKey(0, false));
		assert.notEqual(stateKey(0, false), stateKey(1, false));
		assert.equal(stateKey(1, false), stateKey(1, false));
	}
});

test("builds card flow view keys from normalized filters", async () => {
	await ensureObsidianStub();
	const {
		getCardFlowChangeIntent,
		getCardFlowViewStateKey,
	} = await import("../src/ui/KnomoViewStateKeys");

	const key = getCardFlowViewStateKey({
		activeNav: "all",
		scopeFilter: "all",
		activeTagKey: "project",
		searchQuery: "  Memo  ",
		searchDateFilter: "week",
		recordStatsSearchFilter: null,
	});

	assert.equal(getCardFlowChangeIntent(key, {
		activeNav: "all",
		scopeFilter: "all",
		activeTagKey: "project",
		searchQuery: "memo",
		searchDateFilter: "week",
		recordStatsSearchFilter: null,
	}), "content-change");
	assert.equal(getCardFlowChangeIntent(key, {
		activeNav: "all",
		scopeFilter: "all",
		activeTagKey: "other",
		searchQuery: "memo",
		searchDateFilter: "week",
		recordStatsSearchFilter: null,
	}), "view-scope-change");
});

test("keys record stats idle state as loading", async () => {
	await ensureObsidianStub();
	const { getCardFlowStateKey } = await import("../src/ui/KnomoViewStateKeys");
	const base = {
		activeNav: "record-stats" as const,
		recordStatsView: "week" as const,
		recordStatsSelectedDate: new Date(2026, 5, 1),
		today: new Date(2026, 5, 2),
		presentation: {
			type: "empty" as const,
			title: "Loading",
			description: "",
		},
	};

	assert.equal(
		getCardFlowStateKey({
			...base,
			recordStatsSnapshot: { state: "idle", error: null, updating: false, valid: false },
		}),
		getCardFlowStateKey({
			...base,
			recordStatsSnapshot: { state: "loading", error: null, updating: false, valid: false },
		}),
	);
	assert.notEqual(
		getCardFlowStateKey({
			...base,
			recordStatsSnapshot: { state: "ready", error: null, updating: false, valid: true },
		}),
		getCardFlowStateKey({
			...base,
			recordStatsSnapshot: { state: "ready", error: null, updating: true, valid: false },
		}),
	);
	assert.notEqual(
		getCardFlowStateKey({ ...base, recordStatsSnapshot: { state: "ready", error: null, updating: false, valid: true } }),
		getCardFlowStateKey({ ...base, recordStatsSnapshot: { state: "ready", error: null, updating: false, valid: false } }),
		"静默失效也必须触发撤下旧被引用入口",
	);
});
