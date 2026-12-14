import test from "node:test";
import assert from "node:assert/strict";
import { createDeferred } from "./helpers/deferred";

import type { MemoViewItem } from "../src/types/memoView";
import { ensureObsidianStub } from "./helpers/obsidianStub";

test("实际减员才提示来源变化，同组下一次无减员复核清除旧提示", async () => {
	const { RandomReunionController } = await loadController();
	let renders = 0;
	const controller = new RandomReunionController({ loadRandomReunionMemos: async () => [makeMemo("a"), makeMemo("b")],
		openRandomReunionMemo: async () => {}, markRandomReunionReviewed: async () => {},
		isRandomActive: () => true, showNotice: () => {}, requestRender: () => { renders++; } });
	await controller.refresh();
	const original = controller.getSnapshot().memos!;
	controller.reconcileMemos([original[0]!], original);
	assert.ok(controller.getSnapshot().error);
	const current = controller.getSnapshot().memos!;
	const before = renders;
	controller.reconcileMemos([...current], current);
	assert.equal(controller.getSnapshot().error, null);
	assert.equal(renders, before + 1);
});

test("refreshes random reunion once while loading and preserves render transitions", async () => {
	const { RandomReunionController } = await loadController();
	const sourceMemos = [makeMemo("memo-1"), makeMemo("memo-2")];
	const randomMemos = [sourceMemos[1]];
	let randomCalls = 0;
	let requestedCount = 0;
	let renderCalls = 0;
	let resolveRandom!: (memos: MemoViewItem[]) => void;
	const randomPromise = new Promise<MemoViewItem[]>((resolve) => {
		resolveRandom = resolve;
	});
	const controller = new RandomReunionController({
		loadRandomReunionMemos: (count) => {
			randomCalls += 1;
			requestedCount = count;
			return randomPromise;
		},
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async () => {},
		isRandomActive: () => true,
		showNotice: () => {},
		requestRender: () => {
			renderCalls += 1;
		},
	});

	const firstRefresh = controller.refresh();
	const secondRefresh = controller.refresh();
	await Promise.resolve();

	assert.equal(controller.getSnapshot().status, "loading-candidates");
	assert.equal(controller.getSnapshot().memos, null);
	assert.equal(randomCalls, 1);
	assert.equal(requestedCount, 10);
	assert.equal(renderCalls, 1);

	resolveRandom(randomMemos);
	await Promise.all([firstRefresh, secondRefresh]);

	assert.equal(controller.getSnapshot().status, "ready");
	assert.deepEqual(controller.getSnapshot().memos, randomMemos);
	assert.equal(renderCalls, 2);
});

test("keeps the current random reunion batch visible while loading the next group", async () => {
	const { RandomReunionController } = await loadController();
	const firstMemos = [makeMemo("memo-1")];
	const nextMemos = [makeMemo("memo-2")];
	const deferred = createDeferred<MemoViewItem[]>();
	let loadCalls = 0;
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => {
			loadCalls += 1;
			return loadCalls === 1 ? firstMemos : deferred.promise;
		},
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async () => {},
		isRandomActive: () => true,
		showNotice: () => {},
		requestRender: () => {},
	});
	await controller.refresh();

	const refreshing = controller.refresh();
	await Promise.resolve();

	assert.equal(controller.getSnapshot().status, "loading-candidates");
	assert.deepEqual(controller.getSnapshot().memos, firstMemos);
	assert.equal(controller.getSnapshot().status, "loading-candidates");
	assert.deepEqual(controller.getSnapshot().memos, firstMemos);

	deferred.resolve(nextMemos);
	await refreshing;
	assert.equal(controller.getSnapshot().status, "ready");
	assert.deepEqual(controller.getSnapshot().memos, nextMemos);
});

test("keeps the current random reunion batch when loading the next group fails", async () => {
	const { RandomReunionController } = await loadController();
	const firstMemos = [makeMemo("memo-1")];
	const notices: string[] = [];
	let loadCalls = 0;
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => {
			loadCalls += 1;
			if (loadCalls > 1) throw new Error("next group unavailable");
			return firstMemos;
		},
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async () => {},
		isRandomActive: () => true,
		showNotice: (message) => notices.push(message),
		requestRender: () => {},
	});
	await controller.refresh();

	await controller.refresh();

	assert.equal(controller.getSnapshot().status, "ready");
	assert.deepEqual(controller.getSnapshot().memos, firstMemos);
	assert.match(controller.getSnapshot().error!, /previous results/i);
	assert.deepEqual(notices, []);
});

test("reports random reunion refresh errors without presenting a false empty result", async () => {
	const { RandomReunionController } = await loadController();
	const notices: string[] = [];
	let renderCalls = 0;
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => {
			throw new Error("random source unavailable");
		},
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async () => {},
		isRandomActive: () => true,
		showNotice: (message) => notices.push(message),
		requestRender: () => {
			renderCalls += 1;
		},
	});

	await controller.refresh();

	assert.equal(controller.getSnapshot().status, "failed");
	assert.equal(controller.getSnapshot().error, "random source unavailable");
	assert.equal(controller.getSnapshot().memos, null);
	assert.deepEqual(notices, []);
	assert.equal(renderCalls, 2);
});

test("reports candidate loading failure without an identity phase", async () => {
	const { RandomReunionController } = await loadController();
	const notices: string[] = [];
	const states: string[] = [];
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => {
			throw new Error("candidate loading failed");
		},
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async () => {},
		isRandomActive: () => true,
		showNotice: (message) => notices.push(message),
		requestRender: () => { states.push(controller.getSnapshot().status); },
	});

	await controller.refresh();

	assert.deepEqual(states, ["loading-candidates", "failed"]);
	assert.equal(controller.getSnapshot().status, "failed");
	assert.equal(controller.getSnapshot().memos, null);
	assert.equal(notices.length, 0);
});

test("clears cached random reunion memos before the next Catalog refresh", async () => {
	const { RandomReunionController } = await loadController();
	const firstMemo = makeMemo("memo-1");
	const secondMemo = makeMemo("memo-2");
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => [firstMemo, secondMemo],
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async () => {},
		isRandomActive: () => true,
		showNotice: () => {},
		requestRender: () => {},
	});
	await controller.refresh();

	assert.deepEqual(controller.getSnapshot().memos, [firstMemo, secondMemo]);
	controller.clearMemos();
	assert.equal(controller.getSnapshot().memos, null);
	assert.equal(controller.getSnapshot().status, "idle");
});

test("展示历史只收录已提交的三批，失败、取消、返回和列表清理不记录回看", async () => {
	const { RandomReunionController } = await loadController();
	const histories: string[][][] = [];
	let reviewCalls = 0;
	let active = true;
	let mode: "ready" | "failed" | "pending" = "ready";
	const pending = createDeferred<MemoViewItem[]>();
	let signal: AbortSignal | undefined;
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async (_count, request) => {
			histories.push(request.shownBatches.map(batch => [...batch]));
			signal = request.signal;
			if (mode === "failed") throw new Error("failed");
			if (mode === "pending") return pending.promise;
			return [makeMemo(`batch-${histories.length}`)];
		},
		openRandomReunionMemo: async () => {}, markRandomReunionReviewed: async () => { reviewCalls++; },
		isRandomActive: () => active, showNotice: () => {}, requestRender: () => {},
	});
	for (let i = 0; i < 4; i++) await controller.refresh();
	assert.deepEqual(histories[3], [["batch-1"], ["batch-2"], ["batch-3"]]);
	const accepted = controller.getSnapshot().acceptedBatchId;
	assert.equal(accepted, controller.getSnapshot().batchId);
	mode = "failed";
	await controller.refresh();
	assert.equal(controller.getSnapshot().acceptedBatchId, accepted);
	mode = "pending";
	const loading = controller.refresh();
	assert.notEqual(controller.getSnapshot().batchId, accepted);
	assert.equal(controller.getSnapshot().acceptedBatchId, accepted);
	active = false;
	controller.cancelPending();
	assert.equal(signal?.aborted, true);
	pending.resolve([makeMemo("late")]);
	await loading;
	assert.equal(controller.getSnapshot().acceptedBatchId, accepted);
	assert.deepEqual(controller.getSnapshot().memos?.map(memo => memo.id), ["batch-4"]);
	active = true;
	mode = "ready";
	controller.clearMemos();
	assert.equal(controller.getSnapshot().acceptedBatchId, null);
	await controller.refresh();
	assert.notEqual(controller.getSnapshot().acceptedBatchId, accepted);
	assert.deepEqual(histories.at(-1), [["batch-2"], ["batch-3"], ["batch-4"]]);
	assert.equal(reviewCalls, 0);
	controller.dispose();
	await controller.refresh();
	assert.deepEqual(histories.at(-1), []);
});

test("clearing random reunion invalidates an in-flight result", async () => {
	const { RandomReunionController } = await loadController();
	const deferred = createDeferred<MemoViewItem[]>();
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => deferred.promise,
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async () => {},
		isRandomActive: () => false,
		showNotice: () => {},
		requestRender: () => {},
	});

	const refreshing = controller.refresh();
	controller.clearMemos();
	deferred.resolve([makeMemo("stale")]);
	await refreshing;

	assert.equal(controller.getSnapshot().status, "idle");
	assert.equal(controller.getSnapshot().memos, null);
});

test("keeps explicit review available for Time buoy cards", async () => {
	const { RandomReunionController } = await loadController();
	const reviewedMemoIds: string[] = [];
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => [],
		openRandomReunionMemo: async () => {},
		markRandomReunionReviewed: async (memoId) => {
			reviewedMemoIds.push(memoId);
		},
		isRandomActive: () => false,
		showNotice: () => {},
		requestRender: () => {},
	});

	await controller.markReviewed("memo-1");

	assert.deepEqual(reviewedMemoIds, ["memo-1"]);
});

test("opens a random memo once and records exactly one review after Daily succeeds", async () => {
	const { RandomReunionController } = await loadController();
	const memo = makeMemo("memo-1");
	const events: string[] = [];
	let resolveOpen!: () => void;
	const openGate = new Promise<void>((resolve) => { resolveOpen = resolve; });
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => [memo],
		openRandomReunionMemo: async () => {
			events.push("open");
			await openGate;
		},
		markRandomReunionReviewed: async (memoId) => { events.push(`review:${memoId}`); },
		isRandomActive: () => true,
		showNotice: () => {},
		requestRender: () => {},
	});
	await controller.refresh();

	const first = controller.openMemo(memo.id);
	const second = controller.openMemo(memo.id);
	assert.deepEqual(events, ["open"]);
	resolveOpen();
	await Promise.all([first, second]);

	assert.deepEqual(events, ["open", "review:memo-1"]);
});

test("does not review when Daily opening fails and distinguishes review persistence failure", async () => {
	const { RandomReunionController } = await loadController();
	const memo = makeMemo("memo-1");
	const notices: string[] = [];
	let reviewCalls = 0;
	let failOpen = true;
	const controller = new RandomReunionController({
		loadRandomReunionMemos: async () => [memo],
		openRandomReunionMemo: async () => {
			if (failOpen) throw new Error("Daily unavailable");
		},
		markRandomReunionReviewed: async () => {
			reviewCalls += 1;
			throw new Error("Local review storage unavailable");
		},
		isRandomActive: () => true,
		showNotice: (message) => notices.push(message),
		requestRender: () => {},
	});
	await controller.refresh();

	await controller.openMemo(memo.id);
	assert.equal(reviewCalls, 0);
	assert.equal(notices[0], "Random revisit failed to open: Daily unavailable");

	failOpen = false;
	await controller.openMemo(memo.id);
	assert.equal(reviewCalls, 1);
	assert.equal(notices[1], "Daily note opened, but review status was not saved: Local review storage unavailable");
});

async function loadController(): Promise<typeof import("../src/ui/RandomReunionController")> {
	await ensureObsidianStub();
	return import("../src/ui/RandomReunionController");
}

function makeMemo(id: string): MemoViewItem {
	return {
		id,
		createdAt: "2026-06-02T00:00:00+08:00",
		updatedAt: "2026-06-02T00:00:00+08:00",
		contentSnapshot: id,
		contentHash: `hash-${id}`,
		status: "active",
		tags: [],
		links: [],
		images: [],
		dailyRef: {
			path: "Daily/2026-06-02.md",
			heading: "Memos",
			sectionType: "heading",
			lineNumberHint: 1,
		},
	};
}
