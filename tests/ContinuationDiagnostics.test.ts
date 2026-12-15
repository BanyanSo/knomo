import test from "node:test";
import assert from "node:assert/strict";
import { TFile } from "obsidian";
import { logContinuationFailure } from "../src/utils/continuationDiagnostics";
import { VaultTagIndex } from "../src/services/VaultTagIndex";
import { MemoCatalogService } from "../src/services/MemoCatalogService";
import { InMemoryMemoCatalogStore } from "../src/services/MemoCatalogStore";
import { MemoRelationService } from "../src/services/MemoRelationService";
import { TrashSnapshotStore } from "../src/services/TrashSnapshotStore";

const SENSITIVE_PATH = "Daily/2026-12-14-private.md";
const SENSITIVE_BODY = "秘密日记正文：银行卡与私人计划";
const SENSITIVE_ATTACHMENT = "attachments/private-receipt-2026.png";
const SENSITIVE_MESSAGE = `${SENSITIVE_PATH} | ${SENSITIVE_BODY} | ${SENSITIVE_ATTACHMENT}`;

function assertNoSensitiveLeak(calls: unknown[][]): void {
	assert.ok(calls.length > 0, "expected at least one sanitized diagnostic log");
	for (const args of calls) {
		for (const arg of args) {
			assert.equal(arg instanceof Error, false, "must not pass raw Error instance to console");
			assert.equal(Array.isArray(arg), false, "must not pass raw error array to console");
			if (arg !== null && typeof arg === "object") {
				for (const value of Object.values(arg as Record<string, unknown>)) {
					assert.equal(value instanceof Error, false);
					assert.equal(Array.isArray(value), false);
					assert.notEqual(typeof value, "object", "diagnostic details must remain flat primitives");
				}
			}
		}
		const serialized = JSON.stringify(args);
		assert.equal(serialized.includes(SENSITIVE_PATH), false, "leaked file path");
		assert.equal(serialized.includes(SENSITIVE_BODY), false, "leaked note body");
		assert.equal(serialized.includes(SENSITIVE_ATTACHMENT), false, "leaked attachment name");
		assert.equal(serialized.includes("at "), false, "leaked stack trace");
	}
}

test("logContinuationFailure logs only operation, stage, errorType, and count without leaking raw errors or arrays", (t) => {
	const warns: unknown[][] = [];
	const errors: unknown[][] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
	t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });

	const errorWithCause = new TypeError(SENSITIVE_MESSAGE);
	Object.assign(errorWithCause, { cause: new Error(SENSITIVE_ATTACHMENT) });
	logContinuationFailure("search", "count", errorWithCause, 7);
	logContinuationFailure("relations", "read", [SENSITIVE_PATH, SENSITIVE_BODY, errorWithCause]);
	logContinuationFailure("tag-index", "exclusions", SENSITIVE_MESSAGE);
	logContinuationFailure("view", "refresh", { path: SENSITIVE_PATH, body: SENSITIVE_BODY });

	assert.equal(errors.length, 0);
	assertNoSensitiveLeak(warns);
	assert.deepEqual(warns, [
		["[Knomo] Background continuation failed", { operation: "search", stage: "count", generation: 7, errorType: "TypeError" }],
		["[Knomo] Background continuation failed", { operation: "relations", stage: "read", generation: undefined, errorType: "Array", errorCount: 3 }],
		["[Knomo] Background continuation failed", { operation: "tag-index", stage: "exclusions", generation: undefined, errorType: "string" }],
		["[Knomo] Background continuation failed", { operation: "view", stage: "refresh", generation: undefined, errorType: "object" }],
	]);
});

test("VaultTagIndex sanitizes exclusion and build errors while retaining usable tags and deduplicating diagnostics", async (t) => {
	const warns: unknown[][] = [];
	const errors: unknown[][] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
	t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });

	const file = Object.assign(new TFile(), { path: "Daily/2026-12-14.md", extension: "md", stat: { mtime: 1 } });
	const index = new VaultTagIndex({
		workspace: { containerEl: { win: globalThis } },
		vault: {
			getConfig: () => { throw new Error(SENSITIVE_MESSAGE); },
			getMarkdownFiles: () => [file],
			on: () => ({}),
			offref() {},
		},
		metadataCache: {
			on: () => ({}),
			getFileCache: () => ({ allTags: ["#keep"] }),
		},
	} as never);
	try {
		index.load();
		await index.ensureReady();
		assert.deepEqual(index.getSnapshot().suggestions, ["keep"]);
		assert.equal(index.getSnapshot().exclusionState, "degraded");
	} finally {
		index.unload();
	}

	const failingIndex = new VaultTagIndex({
		workspace: { containerEl: { win: globalThis } },
		vault: {
			getConfig: () => [],
			getMarkdownFiles: () => { throw new RangeError(SENSITIVE_MESSAGE); },
			on: () => ({}),
			offref() {},
		},
		metadataCache: {
			on: () => ({}),
			getFileCache: () => null,
		},
	} as never);
	try {
		failingIndex.load();
		await assert.rejects(() => failingIndex.ensureReady(), RangeError);

		assert.equal(errors.length, 0);
		assertNoSensitiveLeak(warns);
		assert.equal(warns.some(([, details]) => (details as { operation: string; stage: string }).operation === "tag-index" && (details as { stage: string }).stage === "exclusions"), true);
		assert.equal(warns.some(([, details]) => (details as { operation: string; stage: string }).operation === "tag-index" && (details as { stage: string }).stage === "build"), true);
	} finally {
		failingIndex.unload();
	}
});

test("MemoCatalogService and TrashSnapshotStore sanitize listener errors without blocking other listeners", async (t) => {
	const warns: unknown[][] = [];
	const errors: unknown[][] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
	t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });

	const catalog = new MemoCatalogService(new InMemoryMemoCatalogStore());
	await catalog.open();
	let secondCatalogListenerCalled = 0;
	catalog.onChange(() => { throw new Error(SENSITIVE_MESSAGE); });
	catalog.onChange(() => { secondCatalogListenerCalled++; });
	catalog.close();
	assert.equal(secondCatalogListenerCalled, 1);

	let secondTrashListenerCalled = 0;
	const trashApp = {
		vault: {
			getAbstractFileByPath: () => null,
			adapter: { exists: async () => false, read: async () => "[]" },
		},
	} as never;
	const trashStore = new TrashSnapshotStore(trashApp, () => "Monthly");
	const unsub1 = trashStore.subscribe(() => { throw new TypeError(SENSITIVE_MESSAGE); });
	const unsub2 = trashStore.subscribe(() => { secondTrashListenerCalled++; });
	try {
		trashStore.invalidate();
		assert.equal(secondTrashListenerCalled, 1);
	} finally {
		unsub1();
		unsub2();
		trashStore.dispose();
	}

	assert.equal(errors.length, 0);
	assertNoSensitiveLeak(warns);
	assert.deepEqual(
		warns.map(([, details]) => {
			const d = details as { operation: string; stage: string; errorType: string };
			return `${d.operation}:${d.stage}:${d.errorType}`;
		}),
		["catalog:change-listener:Error", "trash:state-listener:TypeError"],
	);
});

test("MemoRelationService sanitizes error arrays and recovery errors without leaking paths or messages", async (t) => {
	const warns: unknown[][] = [];
	const errors: unknown[][] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
	t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });

	const store = new InMemoryMemoCatalogStore();
	await store.open();
	const catalog = new MemoCatalogService(store);
	let scanAttempts = 0;
	const service = new MemoRelationService(catalog, {
		getReadBlocker: () => false,
		getFailedFileCount: () => 1,
		requestScan: async () => {
			scanAttempts++;
			throw new Error(SENSITIVE_MESSAGE);
		},
	});
	try {
		const first = await service.read();
		assert.equal(first.recovering, true);
		await new Promise(resolve => setTimeout(resolve, 20));
		assert.equal(scanAttempts, 1);

		const second = await service.read();
		assert.equal(second.complete, false);
		assert.ok(second.errors.length > 0);

		t.mock.method(store, "getCoverage", async () => {
			throw new RangeError(SENSITIVE_MESSAGE);
		});
		await service.refreshState();

		assert.equal(errors.length, 0);
		assertNoSensitiveLeak(warns);
		const stages = warns.map(([, details]) => (details as { stage: string }).stage);
		assert.equal(stages.includes("scan-recovery"), true);
		assert.equal(stages.includes("read"), true);
		assert.equal(stages.includes("state-refresh"), true);
		const readLog = warns.find(([, details]) => (details as { stage: string }).stage === "read")?.[1] as { errorType: string; errorCount: number };
		assert.equal(readLog.errorType, "Array");
		assert.equal(readLog.errorCount, second.errors.length);
	} finally {
		service.dispose();
		catalog.close();
	}
});
