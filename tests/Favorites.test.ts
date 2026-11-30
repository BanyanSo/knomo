import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import type { TFile } from "obsidian";
import type { FavoriteCollection, FavoriteItem } from "../src/types/favorite";
import { ensureObsidianStub } from "./helpers/obsidianStub";

const DAILY = "Daily/2026-11-18.md";
const FILE = "Monthly/knomo-favorite.json";
const DATE = "2026-11-18";
const BODY = "## Memos\n- 09:30:27 identical #work\n- 09:30:27 identical #work\n";
const anchoredBody = "## Memos\n- 10:00 first #work ^first\n- 11:00 second #home ^second\n";
const item = (blockId = "first", sourcePath = DAILY): FavoriteItem => ({
	favoriteId: randomUUID(), sourcePath, blockId, memoTime: "10:00", starredAt: "2026-11-18T00:00:00.000Z",
});
const collection = (items: FavoriteItem[]): FavoriteCollection => ({ kind: "knomo-favorite", version: 1, collectionId: randomUUID(), items });

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

async function fixture(initial: Record<string, string> = { [DAILY]: BODY }, savedHint: unknown = null) {
	await ensureObsidianStub();
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const { FavoriteStore } = await import("../src/services/FavoriteStore");
	const { FavoriteService } = await import("../src/services/FavoriteService");
	const { DailyAnchorSourceUnlocatedError } = await import("../src/services/DailyMemoAnchor");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MarkdownMutationService } = await import("../src/services/MarkdownMutationService");
	const { DailyMemoWriteGateway } = await import("../src/services/DailyMemoWriteGateway");
	const vault = new InMemoryVault(initial);
	const app = vault.app;
	let folder = "Monthly", loaded = true, hint = savedHint;
	let dailyPrefix = "Daily/";
	Object.assign(app, { workspace: { getActiveViewOfType: () => null, containerEl: { win: { setTimeout } } },
		loadLocalStorage: () => hint, saveLocalStorage: (_key: string, value: unknown) => { hint = value; },
		fileManager: { trashFile: async (file: TFile) => { vault.remove(file.path); store.fileChanged(file.path, "delete"); } } });
	const store = new FavoriteStore(app, () => folder, () => loaded);
	const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
	const parser = new DiaryMemoParser(async bytes => hash(bytes));
	const getDate = (path: string) => path.startsWith(dailyPrefix) && /\d{4}-\d{2}-\d{2}\.md$/u.test(path) ? path.slice(-13, -3) : null;
	const readSource = async (path = DAILY) => {
		const logicalDate = getDate(path), body = vault.read(path);
		if (!logicalDate || body === null) throw new DailyAnchorSourceUnlocatedError();
		return { path, logicalDate, ...await parser.parse({ sourcePath: path, logicalDate, bytes: Buffer.from(body) }) };
	};
	const index = async () => undefined;
	const gateway = new DailyMemoWriteGateway(app, parser);
	const mutation = new MarkdownMutationService(app, {
		getLogicalDateForPath: path => getDate(path)!, getDailyFileForDate: async () => app.vault.getAbstractFileByPath(DAILY) as TFile,
		getWriteHeading: () => "## Memos", getMemoTimeFormat: () => "HH:mm", updateCatalogPartition: index, refreshCatalogPaths: index,
		onDailyConfirmed: result => service.confirmed(result),
	}, gateway);
	const service = new FavoriteService(store, {
		getDate, getFileIdentity: path => app.vault.getAbstractFileByPath(path),
		readSource, isSourceCurrent: async source => {
			const body = vault.read(source.path);
			return body !== null && source.logicalDate === getDate(source.path) && hash(Buffer.from(body)) === source.sourceRevision;
		},
		createBlockReference: (observation, validateSelection) =>
			mutation.createBlockReference({ sourcePath: observation.sourcePath, observation, validateSelection }),
	});
	const create = app.vault.create.bind(app.vault), process = app.vault.process.bind(app.vault);
	app.vault.create = async (path, text) => {
		const file = await create(path, text);
		store.fileChanged(path, "create");
		return file;
	};
	app.vault.process = async (file, update) => {
		const text = await process(file, update);
		if (file.path.endsWith(".json")) store.fileChanged(file.path);
		return text;
	};
	await store.retry();
	return { app, vault, store, service, parser, gateway, readSource, getDate, index, rawCreate: create, localHint: () => hint,
		favorites: (path = FILE) => JSON.parse(vault.read(path)!) as FavoriteCollection,
		setLoaded: (value: boolean) => { loaded = value; },
		setFolder: (value: string) => { folder = value; store.configurationChanged(); },
		setDailyPrefix: (value: string) => { dailyPrefix = value; service.configurationChanged(); },
		drain: () => store.retry(),
	};
}

async function renameDaily(f: Awaited<ReturnType<typeof fixture>>, target: string): Promise<void> {
	const original = f.app.vault.getAbstractFileByPath(DAILY)!;
	const body = f.vault.read(DAILY)!;
	f.vault.remove(DAILY);
	await f.app.vault.create(target, body);
	original.path = target;
	const lookup = f.app.vault.getAbstractFileByPath.bind(f.app.vault);
	f.app.vault.getAbstractFileByPath = path => path === target && lookup(path) ? original : lookup(path);
	f.service.sourceChanged(DAILY, "rename", target);
}

test("same-text Memos get independent native anchors, stale handles never acquire a new target", async () => {
	const f = await fixture();
	const first = (await f.readSource()).observations[0]!;
	const second = (await f.readSource()).observations[1]!;
	assert.equal(f.vault.read(FILE), null);
	const star = f.service.star(first);
	assert.equal(f.service.cardState(first).disabled, true);
	await assert.rejects(f.service.star(first));
	await star;
	await assert.rejects(f.service.star(second), /stale/u);
	const [a, b] = (await f.readSource()).observations;
	await f.service.star(b!);
	const current = (await f.readSource()).observations;
	assert.notEqual(current[0]!.existingBlockId, current[1]!.existingBlockId);
	assert.deepEqual(current.map(memo => [memo.time, memo.content]), [[a!.time, a!.content], [b!.time, b!.content]]);
	assert.equal(f.favorites().items.length, 2);
	const bytes = f.vault.read(DAILY);
	const firstId = f.service.cardState(current[0]!).favoriteId!;
	await f.service.star(current[0]!);
	assert.equal(f.service.cardState(current[0]!).favoriteId, firstId);
	assert.equal(f.vault.read(DAILY), bytes);
	await f.service.unstar(current[0]!, firstId);
	await f.service.star(current[0]!);
	await assert.rejects(f.service.unstar(current[0]!, firstId), /selection/u);
	for (const memo of current) {
		await f.service.resolve(memo.sourcePath);
		await f.service.unstar(memo, f.service.cardState(memo).favoriteId!);
	}
	assert.deepEqual(f.favorites().items, []);
	assert.equal(f.vault.read(DAILY), bytes);
});

test("only a confirmed vacant working path allows creating Favorites", async t => {
	const valid = collection([item()]);
	for (const text of ["broken", JSON.stringify({ ...valid, version: 2 }),
		JSON.stringify({ ...valid, items: [item(), item()] }),
		JSON.stringify({ ...valid, items: [{ ...item(), memoTime: "24:00" }] }),
		JSON.stringify({ ...valid, items: [{ ...item(), sourcePath: "../Daily.md" }] }),
		JSON.stringify({ ...valid, items: [{ ...item(), extra: true }] }),
	]) {
		const f = await fixture({ [DAILY]: BODY, [FILE]: text });
		const create = t.mock.method(f.app.vault, "create");
		assert.equal(f.store.getState().status, "error");
		await assert.rejects(f.service.star((await f.readSource()).observations[0]!));
		assert.equal(create.mock.callCount(), 0);
		assert.equal(f.vault.read(DAILY), BODY);
		assert.equal(f.vault.read(FILE), text);
	}
	for (const blocked of ["unloaded", "parent file", "I/O failure"]) {
		await t.test(blocked, async t => {
			const f = await fixture(blocked === "parent file" ? { [DAILY]: BODY, Monthly: "occupied" } : undefined);
			const create = t.mock.method(f.app.vault, "create");
			if (blocked === "unloaded") f.app.vault.adapter.exists = async path => path === FILE;
			if (blocked === "I/O failure") f.app.vault.adapter.exists = async () => { throw new Error("unavailable"); };
			await f.drain();
			assert.equal(f.store.getState().status, "error");
			await assert.rejects(f.service.star((await f.readSource()).observations[0]!));
			assert.equal(create.mock.callCount(), 0);
			assert.equal(f.vault.read(DAILY), BODY);
			f.service.dispose();
		});
	}
});

test("after deletion or restart, reading is passive and the next star starts a new collection in the current folder", async t => {
	for (const running of [true, false]) {
		await t.test(running ? "deleted while open" : "deleted before restart", async t => {
			const saved = collection([item()]);
			const previous = JSON.stringify(saved);
			const trash = '{"kind":"knomo-trash","items":[]}';
			const oldPath = "Other/knomo-favorite.json", trashPath = "Monthly/knomo-trash.json";
			const f = await fixture({ [DAILY]: anchoredBody, [oldPath]: running ? previous : "broken", [trashPath]: trash,
				...(running ? { [FILE]: previous } : {}) }, { path: FILE, collectionId: saved.collectionId });
			const create = t.mock.method(f.app.vault, "create");
			const enumerate = t.mock.method(f.app.vault, "getFiles");
			const oldSelection = f.store.select();
			if (running) {
				await f.service.resolve(DAILY);
				f.vault.remove(FILE);
				f.store.fileChanged(FILE, "delete");
			}
			await f.service.retry(false);
			await f.service.retry();
			assert.equal(f.store.getState().status, "ready");
			assert.equal(f.service.persistedCount, 0);
			assert.equal(f.vault.read(FILE), null);
			assert.equal(create.mock.callCount(), 0);
			const [, second] = (await f.readSource()).observations;
			if (running) await assert.rejects(f.service.star(second!, oldSelection), /selection changed/iu);
			assert.equal(f.service.cardState(second!).disabled, false);
			await f.service.star(second!);
			assert.equal(create.mock.callCount(), 1);
			assert.equal(create.mock.calls[0]?.arguments[0], FILE);
			assert.notEqual(f.favorites().collectionId, saved.collectionId);
			assert.deepEqual(f.favorites().items.map(x => x.blockId), ["second"]);
			assert.equal(f.vault.read(DAILY), anchoredBody);
			assert.equal(f.vault.read(trashPath), trash);
			assert.equal(f.vault.read(oldPath), running ? previous : "broken");
			assert.equal(enumerate.mock.callCount(), 0);
		});
	}
});

test("the final asynchronous path check is followed by Daily validation before JSON creation", async t => {
	const f = await fixture({ [DAILY]: anchoredBody });
	await f.app.vault.createFolder("Monthly");
	const entered = deferred(), release = deferred();
	const exists = f.app.vault.adapter.exists.bind(f.app.vault.adapter);
	let checks = 0;
	f.app.vault.adapter.exists = async path => {
		if (path === FILE && ++checks === 2) { entered.resolve(); await release.promise; }
		return exists(path);
	};
	const create = t.mock.method(f.app.vault, "create");
	const task = f.service.star((await f.readSource()).observations[0]!);
	await entered.promise;
	f.vault.replace(DAILY, anchoredBody.replace(" ^first", ""));
	release.resolve();
	await assert.rejects(task, /Daily source changed/u);
	assert.equal(create.mock.callCount(), 0);
});

test("late arrival supersedes a vacant selection and read-only recheck enables the returned collection", async t => {
	const saved = collection([item()]);
	const text = JSON.stringify(saved);
	const f = await fixture({ [DAILY]: anchoredBody }, { path: FILE, collectionId: saved.collectionId });
	const create = t.mock.method(f.app.vault, "create");
	const second = (await f.readSource()).observations[1]!;
	const selection = f.service.cardState(second).selection;
	assert.ok(selection);
	await f.rawCreate(FILE, text);
	// 尚无宿主事件，旧菜单仍不能用当前文件继续提交。
	await assert.rejects(f.service.star(second, selection), /selection changed/iu);
	await f.service.retry();
	assert.equal(f.service.persistedCount, 1);
	assert.equal(f.vault.read(FILE), text);
	assert.equal(f.vault.read(DAILY), anchoredBody);
	assert.equal(create.mock.callCount(), 0);
});

test("a parent folder create event locates the Favorites file that arrived with it", async () => {
	const f = await fixture();
	const { TFolder } = await import("obsidian");
	const saved = collection([item()]);
	const previous = f.store.select();
	assert.equal(previous?.file, null);
	await f.rawCreate(FILE, JSON.stringify(saved));
	const folder = f.app.vault.getAbstractFileByPath("Monthly");
	assert.ok(folder instanceof TFolder);
	f.store.fileChanged(folder.path, "create");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(f.service.persistedCount, 1);
	assert.equal(f.store.select()?.collectionId, saved.collectionId);
	assert.notEqual(f.store.select(), previous);
	f.service.dispose();
});

test("the Vault create collision preserves a file that arrives at the commit boundary", async t => {
	const text = JSON.stringify(collection([item()]));
	const f = await fixture({ [DAILY]: anchoredBody });
	const create = f.app.vault.create.bind(f.app.vault);
	t.mock.method(f.app.vault, "create", async (path: string, value: string) => {
		await f.rawCreate(path, text);
		return create(path, value);
	});
	await assert.rejects(f.service.star((await f.readSource()).observations[1]!), /write could not be confirmed/u);
	assert.equal(f.vault.read(FILE), text);
	assert.equal(f.service.persistedCount, 1);
});

test("byte-identical replacement invalidates a pending query and count before the Vault event", async () => {
	const { CatalogDiscoveryInvalidatedError } = await import("../src/services/CatalogReadService");
	const { queryFavorites, countFavorites } = await import("../src/services/FavoriteQuery");
	const text = JSON.stringify(collection([item()]));
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: text });
	await f.service.resolve(DAILY);
	const pageReady = deferred(), countReady = deferred(), release = deferred();
	const read = {
		query: async () => { pageReady.resolve(); await release.promise; },
		getFileSourceRevision: async () => (await f.readSource()).sourceRevision,
		count: async () => { countReady.resolve(); await release.promise; return { catalogRevision: 1, complete: true, count: 1 }; },
	} as unknown as import("../src/services/CatalogReadService").CatalogReadService;
	const page = queryFavorites(read, f.service, { limit: 1 });
	const count = countFavorites(read, f.service, {}, { catalogRevision: 1, readState: "ready" }, new AbortController().signal);
	await Promise.all([pageReady.promise, countReady.promise]);
	f.vault.remove(FILE);
	await f.rawCreate(FILE, text);
	release.resolve();
	await assert.rejects(page, CatalogDiscoveryInvalidatedError);
	await assert.rejects(count, CatalogDiscoveryInvalidatedError);
	await f.service.retry();
	assert.equal(f.service.persistedCount, 1);
});

test("拾星集健康重进复用发现结果，文件事件和显式重试仍核对来源", async t => {
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(collection([item()])) });
	const enumerate = t.mock.method(f.app.vault, "getFiles");
	await f.service.retry(false);
	await f.service.retry(false);
	assert.equal(enumerate.mock.callCount(), 0);

	const data = f.favorites();
	data.items = [];
	f.vault.replace(FILE, JSON.stringify(data));
	f.store.fileChanged(FILE);
	await f.service.retry(false);
	assert.equal(f.service.persistedCount, 0);
	assert.equal(enumerate.mock.callCount(), 0);
	await f.service.retry();
	assert.equal(enumerate.mock.callCount(), 0);

	// 目录同步或改名可以只触发父目录事件。
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const { TFolder } = await import("obsidian");
	f.vault.deliverFrom(new InMemoryVault({ "Arrived/knomo-favorite.json": JSON.stringify(data) }));
	const folder = f.app.vault.getAbstractFileByPath("Arrived");
	assert.ok(folder instanceof TFolder);
	const revision = f.service.revision;
	f.store.fileChanged(folder.path, "rename", ".trash/Previous");
	assert.equal(f.service.revision, revision);
	await f.service.retry(false);
	assert.equal(f.service.status, "ready");
	f.setFolder("Arrived");
	await f.drain();
	assert.equal(f.service.status, "ready");
});

test("reserved folders do not join live file discovery", async () => {
	const text = JSON.stringify(collection([item()]));
	const f = await fixture({ [FILE]: text });
	for (const folder of [".trash", ".obsidian", "Monthly/_knomo-system"]) {
		await f.app.vault.create(folder + "/knomo-favorite.json", text);
		assert.equal(f.store.getState().status, "ready");
	}
	await f.drain();
	assert.equal(f.store.getState().status, "ready");
});

test("same-name folders only block the configured Favorites path", async () => {
	const text = JSON.stringify(collection([item()]));
	const f = await fixture({ [FILE]: text });
	const folder = "Archive/knomo-favorite.json";
	await f.app.vault.createFolder(folder);
	f.store.fileChanged(folder);
	assert.equal(f.store.getState().status, "ready");
	await f.drain();
	assert.equal(f.store.getState().status, "ready");
	assert.equal(f.service.persistedCount, 1);
	const occupied = await fixture();
	await occupied.app.vault.createFolder(FILE);
	occupied.store.fileChanged(FILE);
	await occupied.drain();
	assert.equal(occupied.store.getState().status, "error");
	f.vault.remove(FILE);
	await f.app.vault.createFolder(FILE);
	f.setFolder("Next");
	f.store.fileChanged(FILE);
	await f.drain();
	assert.equal(f.store.getState().status, "ready");
});

test("latest valid collection is mutated atomically and read-back confirms a write that threw", async () => {
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(collection([item()])) });
	const next = f.favorites(), original = next.items[0]!;
	const other = item("external", "Daily/2026-11-17.md");
	const process = f.app.vault.process.bind(f.app.vault);
	f.app.vault.process = async (file, update) => {
		f.vault.replace(FILE, JSON.stringify({ ...next, items: [original, other] }));
		await process(file, update);
		throw new Error("after writing");
	};
	const second = (await f.readSource()).observations[1]!;
	await f.service.star(second);
	assert.deepEqual(f.favorites().items.map(record => record.blockId), ["first", "external", "second"]);
	assert.equal(f.vault.read(DAILY), anchoredBody);
	await f.service.resolve(DAILY);
	assert.ok(f.service.cardState(second).favoriteId);
});

test("failed first JSON creation preserves the Daily anchor and retry reuses it", async () => {
	const f = await fixture();
	const create = f.app.vault.create.bind(f.app.vault);
	f.app.vault.create = async () => { throw new Error("JSON unavailable"); };
	await assert.rejects(f.service.star((await f.readSource()).observations[0]!), /write could not be confirmed/u);
	const selected = (await f.readSource()).observations[0]!;
	assert.ok(selected.existingBlockId);
	assert.equal(f.vault.read(FILE), null);
	f.app.vault.create = create;
	await f.service.star(selected);
	assert.equal(f.favorites().items[0]?.blockId, selected.existingBlockId);
});

test("first creation verifies the Daily again after preparing the destination folder", async () => {
	const f = await fixture();
	const create = f.app.vault.createFolder.bind(f.app.vault);
	f.app.vault.createFolder = async path => {
		const folder = await create(path);
		f.vault.replace(DAILY, f.vault.read(DAILY)!.replace("identical", "concurrent update"));
		return folder;
	};
	await assert.rejects(f.service.star((await f.readSource()).observations[0]!), /Daily source changed/u);
	assert.equal(f.vault.read(FILE), null);
	assert.match(f.vault.read(DAILY)!, /concurrent update #work \^[a-z0-9]+/u);
});

test("relocation preserves source until configuration is saved and same-directory retry never resumes cleanup", async () => {
	const text = JSON.stringify(collection([item()]));
	const target = "Next/knomo-favorite.json";
	const f = await fixture({ [FILE]: text });
	f.app.vault.create = f.rawCreate;
	const result = await f.store.relocate("Next", async () => {
		assert.equal(f.vault.read(FILE), text);
		assert.equal(f.vault.read(target), text);
		f.store.fileChanged(target, "create");
		f.setFolder("Next");
	});
	assert.equal(result.error, undefined);
	assert.equal(f.vault.read(FILE), null);
	assert.equal(f.vault.read(target), text);
	const failed = await fixture({ [FILE]: text });
	await assert.rejects(failed.store.relocate("Next", async () => { throw new Error("settings not saved"); }));
	assert.equal(failed.vault.read(FILE), text);
	assert.equal(failed.vault.read(target), text);
	assert.equal(failed.store.getState().status, "ready");
	failed.setFolder("Next");
	assert.equal((await failed.store.relocate("Next", async () => undefined)).error, undefined);
	assert.equal(failed.vault.read(FILE), text);
	assert.equal(failed.vault.read(target), text);
});

test("relocation stops cleanup on source edits and destination occupancy while settings can save", async () => {
	const text = JSON.stringify(collection([item()]));
	const target = "Next/knomo-favorite.json";
	const f = await fixture({ [FILE]: text });
	let settingsSaved = false;
	const result = await f.store.relocate("Next", async () => {
		f.vault.replace(FILE, text + " ");
		f.store.fileChanged(FILE);
		f.setFolder("Next");
		settingsSaved = true;
	});
	assert.equal(settingsSaved, true);
	assert.ok(result.error);
	assert.equal(f.vault.read(FILE), text + " ");
	assert.equal(f.vault.read(target), text);
	const occupied = await fixture({ [FILE]: text, [target]: "unrelated" });
	assert.ok((await occupied.store.relocate("Next", async () => occupied.setFolder("Next"))).error);
	assert.equal(occupied.vault.read(FILE), text);
	assert.equal(occupied.vault.read(target), "unrelated");
});

test("a configured root reads its own collection and ignores device history", async () => {
	const text = JSON.stringify(collection([item()]));
	const root = "knomo-favorite.json";
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: "corrupt", [root]: text }, { path: FILE, collectionId: randomUUID() });
	f.setFolder("");
	await f.drain();
	assert.equal(f.service.persistedCount, 1);
	assert.equal(f.store.getState().path, root);
	assert.equal(f.vault.read(FILE), "corrupt");
});

test("queued star rejects path changes, a return to the same path, and byte-identical replacement before writing Daily", async t => {
	for (const scenario of ["directory", "switch-back", "replace-event", "replace-silent", "new-id"] as const) {
		await t.test(scenario, async () => {
			const text = JSON.stringify(collection([]));
			const f = await fixture({ [DAILY]: BODY, [FILE]: text, "Next/knomo-favorite.json": text });
			const held = deferred(), entered = deferred();
			const blocker = f.store.run(async () => { entered.resolve(); await held.promise; });
			await entered.promise;
			const memo = (await f.readSource()).observations[0]!;
			const selection = f.service.cardState(memo).selection;
			assert.ok(selection);
			const star = f.service.star(memo, selection);
			const writes = t.mock.method(f.app.vault, "process");
			try {
				if (scenario === "directory" || scenario === "switch-back") {
					f.setFolder("Next");
					if (scenario === "switch-back") f.setFolder("Monthly");
				} else if (scenario === "new-id") {
					f.vault.replace(FILE, JSON.stringify(collection([])));
					f.store.fileChanged(FILE);
				} else {
					f.vault.remove(FILE);
					await (scenario === "replace-event" ? f.app.vault.create(FILE, text) : f.rawCreate(FILE, text));
				}
			} finally { held.resolve(); await blocker; }
			await assert.rejects(star, { name: "Error", message: /selection changed/u });
			await f.drain();
			assert.equal(writes.mock.callCount(), 0);
			assert.equal(f.vault.read(DAILY), BODY);
			assert.equal(f.service.persistedCount, 0);
			assert.notEqual(f.service.cardState(memo).selection, selection);
		});
	}
});

test("取消拾星只修改原收藏关系，排队后 Daily 不可读也能完成", async t => {
	const original = item(), other = { ...item("second"), memoTime: "11:00" };
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(collection([original, other])) });
	const memo = (await f.readSource()).observations[0]!;
	await f.service.resolve(DAILY);
	const selection = f.service.cardState(memo).selection;
	assert.ok(selection);
	const release = deferred(), entered = deferred();
	const hold = f.store.run(async () => { entered.resolve(); await release.promise; });
	await entered.promise;
	const read = f.vault.read.bind(f.vault);
	const reads = t.mock.method(f.vault, "read", (path: string) => {
		if (path === DAILY) throw new Error("Daily is temporarily unavailable");
		return read(path);
	});
	const unstar = f.service.unstar(memo, original.favoriteId, selection);
	f.service.sourceChanged(DAILY, "change");
	release.resolve();
	await hold;
	await unstar;
	assert.deepEqual(f.favorites().items, [other]);
	assert.equal(read(DAILY), anchoredBody);
	assert.equal(reads.mock.calls.some(call => call.arguments[0] === DAILY), false);
});

test("unstar keeps the other confirmed bindings from the same Daily available during refresh", async () => {
	const first = item(), second = { ...item("second"), memoTime: "11:00" };
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(collection([first, second])) });
	const [removed, kept] = (await f.readSource()).observations;
	await f.service.resolve(DAILY);
	assert.equal(f.service.cardState(kept!).favoriteId, second.favoriteId);

	await f.service.unstar(removed!, first.favoriteId);
	assert.deepEqual(f.favorites().items, [second]);
	assert.equal(f.service.canRead(removed!), false);
	assert.equal(f.service.canRead(kept!), true);
	assert.equal(f.service.cardState(kept!).favoriteId, second.favoriteId);
	f.service.sourceChanged(DAILY, "change");
	assert.equal(f.service.canRead(kept!), false);
});

test("unstar checks the original favorite ID after a write error and keeps a newly starred ID", async t => {
	for (const outcome of ["confirmed", "pending", "unchanged"] as const) {
		await t.test(outcome, async () => {
			const saved = collection([item()]);
			const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(saved) });
			await f.service.resolve(DAILY);
			const memo = (await f.readSource()).observations[0]!;
			const next = item();
			const process = f.app.vault.process.bind(f.app.vault);
			const write = t.mock.method(f.app.vault, "process", async (file: TFile, update: (content: string) => string) => {
				await process(file, update);
				if (outcome === "pending") f.vault.replace(FILE, JSON.stringify({ ...saved, items: [next] }));
				if (outcome === "unchanged") f.vault.replace(FILE, JSON.stringify(saved));
				throw new Error("write response unavailable");
			});
			const operation = f.service.unstar(memo, saved.items[0]!.favoriteId);
			if (outcome === "confirmed") await operation;
			else await assert.rejects(operation, /write could not be confirmed/u);
			await f.drain();
			assert.equal(write.mock.callCount(), 1);
			assert.deepEqual(f.favorites().items, outcome === "confirmed" ? [] : outcome === "pending" ? [next] : saved.items);
		});
	}
});

test("a first star is recovered by read-only recheck when read-back is unavailable", async () => {
	const f = await fixture();
	const read = f.app.vault.read.bind(f.app.vault);
	let blocked = true;
	f.app.vault.read = file => file.path === FILE && blocked ? Promise.reject(new Error("readonly I/O failure")) : read(file);
	await assert.rejects(f.service.star((await f.readSource()).observations[0]!), /write could not be confirmed/u);
	assert.equal(f.localHint(), null);
	assert.equal(f.favorites().items[0]?.blockId, (await f.readSource()).observations[0]?.existingBlockId);
	blocked = false;
	await f.drain();
	assert.equal(f.service.persistedCount, 1);
});

test("a first star does not publish a stale Daily binding when the Daily changes after JSON creation", async t => {
	for (const when of ["during read-back", "before the create event", "before the Daily change event"] as const) {
		await t.test(when, async () => {
			const f = await fixture({ [DAILY]: anchoredBody });
			const memo = (await f.readSource()).observations[0]!;
			const remaining = anchoredBody.replace("- 10:00 first #work ^first\n", "");
			let changed = false;
			const changeDaily = () => {
				if (changed) return;
				changed = true;
				f.vault.replace(DAILY, remaining);
				if (when !== "before the Daily change event") f.service.sourceChanged(DAILY, "change");
			};
			if (when !== "before the create event") {
				const read = f.app.vault.read.bind(f.app.vault);
				f.app.vault.read = async file => {
					if (file.path === FILE) changeDaily();
					return read(file);
				};
			} else {
				f.app.vault.create = async (path, text) => {
					const file = await f.rawCreate(path, text);
					if (path === FILE) changeDaily();
					return file;
				};
			}
			await assert.rejects(f.service.star(memo), /Daily source changed/u);
			assert.equal(f.vault.read(DAILY), remaining);
			assert.deepEqual(f.favorites().items.map(record => record.blockId), ["first"]);
			assert.equal(f.service.canRead(memo), false);
			assert.equal(f.service.cardState(memo).favoriteId, undefined);
			const latest = (await f.readSource()).observations[0]!;
			assert.equal(f.service.cardState(latest).disabled, false);
			f.service.dispose();
		});
	}
});

test("a confirmed Favorites move keeps Daily rename evidence across the folder change", async t => {
	for (const scenario of ["before the folder changes", "after the folder changes", "an existing copy"] as const) {
		await t.test(scenario, async () => {
			const original = item();
			const text = JSON.stringify(collection([original]));
			const target = "Next/knomo-favorite.json", renamed = "Daily/2026-11-19.md";
			const existing = scenario === "an existing copy";
			const f = await fixture({ [DAILY]: anchoredBody, [FILE]: text, ...(existing ? { [target]: text } : {}) });
			const oldSelection = f.store.select();
			assert.ok(oldSelection);

			const result = await f.store.relocate("Next", async () => {
				if (scenario !== "after the folder changes") await renameDaily(f, renamed);
				f.setFolder("Next");
				if (scenario === "after the folder changes") await renameDaily(f, renamed);
			});
			assert.equal(result.error, undefined);
			assert.notEqual(f.store.select(), oldSelection);
			await f.service.resolve(renamed);
			await f.drain();
			assert.deepEqual(f.favorites(target).items, [{ ...original, sourcePath: existing ? DAILY : renamed }]);
			assert.equal(f.vault.read(FILE), existing ? text : null);
			f.service.dispose();
		});
	}
});

test("explicit relocation retains the source when the target already exists even with identical bytes", async () => {
	const text = JSON.stringify(collection([item()]));
	const target = "Next/knomo-favorite.json";
	const f = await fixture({ [FILE]: text, [target]: text, "Other/knomo-favorite.json": "invalid" });
	const result = await f.store.relocate("Next", async () => f.setFolder("Next"));
	assert.equal(result.existing, true);
	assert.equal(result.sourcePath, FILE);
	assert.equal(f.store.getState().status, "ready");
	assert.equal(f.vault.read(FILE), text);
	assert.equal(f.vault.read(target), text);
});

test("relocation retains the source when the target changes during the final source read before its event arrives", async () => {
	const text = JSON.stringify(collection([item()]));
	const target = "Next/knomo-favorite.json";
	const f = await fixture({ [FILE]: text });
	const read = f.app.vault.read.bind(f.app.vault);
	let saved = false;
	f.app.vault.read = async file => {
		if (saved && file.path === FILE) f.vault.replace(target, text + " ");
		return read(file);
	};
	const result = await f.store.relocate("Next", async () => {
		f.setFolder("Next");
		saved = true;
	});
	assert.ok(result.error);
	assert.equal(result.sourcePath, FILE);
	assert.equal(f.vault.read(FILE), text);
	assert.equal(f.vault.read(target), text + " ");
});

test("relocation reports incomplete if the copied target disappears or is replaced during source trash", async t => {
	for (const replaced of [false, true]) {
		await t.test(replaced ? "byte-identical replacement" : "removed", async () => {
			const text = JSON.stringify(collection([item()]));
			const target = "Next/knomo-favorite.json", renamed = "Daily/2026-11-19.md";
			const f = await fixture({ [DAILY]: anchoredBody, [FILE]: text });
			const { TFile } = await import("obsidian");
			const trash = f.app.fileManager.trashFile.bind(f.app.fileManager);
			f.app.fileManager.trashFile = async source => {
				await Promise.resolve();
				const copied = f.app.vault.getAbstractFileByPath(target);
				assert.ok(copied instanceof TFile);
				f.vault.remove(target);
				f.store.fileChanged(target, "delete");
				if (replaced) await f.app.vault.create(target, text);
				await trash(source);
			};
			const result = await f.store.relocate("Next", async () => {
				await renameDaily(f, renamed);
				f.setFolder("Next");
			});
			assert.ok(result.error);
			await f.service.resolve(renamed);
			await f.drain();
			assert.equal(f.vault.read(FILE), null);
			assert.equal(f.vault.read(target), replaced ? text : null);
			assert.equal(f.store.getState().path, target);
			assert.equal(f.service.persistedCount, replaced ? 1 : 0);
			f.service.dispose();
		});
	}
});

test("file and Daily can arrive in either order and a duplicate anchor revokes only the active binding", async () => {
	const text = JSON.stringify(collection([item()]));
	for (const dailyFirst of [false, true]) {
		const f = await fixture(dailyFirst ? { [DAILY]: anchoredBody } : { [FILE]: text });
		assert.equal(f.service.persistedCount, dailyFirst ? 0 : 1);
		if (!dailyFirst) assert.equal((await f.service.resolve(DAILY)).status, "missing");
		await f.app.vault.create(dailyFirst ? FILE : DAILY, dailyFirst ? text : anchoredBody);
		f.service.sourceChanged(DAILY, "change");
		await f.drain();
		await f.service.resolve(DAILY);
		assert.ok(f.service.cardState((await f.readSource()).observations[0]!).favoriteId);
		f.vault.replace(DAILY, anchoredBody + "- 12:00 duplicate ^first\n");
		f.service.sourceChanged(DAILY, "change");
		await f.service.resolve(DAILY);
		assert.equal(f.service.cardState((await f.readSource()).observations[0]!).favoriteId, undefined);
		assert.equal(f.vault.read(FILE), text);
	}
});

test("an explicit Daily rename follows the same file and blocks an old-path recreation", async () => {
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(collection([item()])) });
	await f.service.resolve(DAILY);
	const original = f.favorites().items[0]!;
	const originalFile = f.app.vault.getAbstractFileByPath(DAILY)!;
	const destination = "Daily/2026-11-17.md";
	await f.app.vault.create(destination, anchoredBody.replace("10:00", "10:00:17"));
	const lookup = f.app.vault.getAbstractFileByPath.bind(f.app.vault);
	originalFile.path = destination;
	f.app.vault.getAbstractFileByPath = path => path === destination ? originalFile : lookup(path);
	f.service.sourceChanged(DAILY, "rename", destination);
	await f.service.resolve(destination);
	await f.drain();
	assert.deepEqual(f.favorites().items, [{ ...original, sourcePath: destination, memoTime: "10:00:17" }]);
	assert.equal(f.service.cardState((await f.readSource()).observations[0]!).favoriteId, undefined);
	await f.service.resolve(destination);
	assert.equal(f.service.cardState((await f.readSource(destination)).observations[0]!).favoriteId, original.favoriteId);
});

test("a known rename into a location occupied by another favorite leaves both relations unbound", async () => {
	const target = "Daily/2026-11-17.md";
	const old = item("first", target);
	const saved = collection([item(), old]);
	const f = await fixture({ [DAILY]: anchoredBody, [target]: anchoredBody.replace("first #work", "other #work"), [FILE]: JSON.stringify(saved) });
	await f.service.resolve(target);
	f.vault.remove(target);
	f.service.sourceChanged(target, "delete");
	await renameDaily(f, target);
	await f.service.resolve(target);
	await f.drain();

	const moved = (await f.readSource(target)).observations[0]!;
	assert.equal(f.service.cardState(moved).disabled, true);
	assert.equal(f.service.cardState(moved).favoriteId, undefined);
	await assert.rejects(f.service.unstar(moved, old.favoriteId));
	await assert.rejects(f.service.star(moved));
	assert.deepEqual(f.favorites(), saved);
});

test("queued rename repair cannot persist against a byte-identical replacement file", async () => {
	const target = "Daily/2026-11-17.md";
	const saved = collection([item()]);
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(saved) });
	const held = deferred(), entered = deferred();
	const blocker = f.store.run(async () => { entered.resolve(); await held.promise; });
	await entered.promise;
	try {
		await renameDaily(f, target);
		await f.service.resolve(target);
		// 文件系统会给重建后的目标分配另一个 TFile，即使磁盘内容相同。
		const lookup = f.app.vault.getAbstractFileByPath.bind(f.app.vault);
		f.vault.remove(target);
		f.service.sourceChanged(target, "delete");
		const replacement = await f.app.vault.create(target, anchoredBody);
		f.app.vault.getAbstractFileByPath = path => path === target ? replacement : lookup(path);
		f.service.sourceChanged(target, "change");
	} finally {
		held.resolve();
		await blocker;
	}
	await f.drain();
	assert.deepEqual(f.favorites(), saved);
});

test("a matching Trash delete and restore transfer a favorite to the new Daily while an old snapshot cannot", async () => {
	const { IndependentTrashService } = await importTrash();
	for (const scenario of ["confirmed", "historical", "reloading", "cancelled-during-reload"] as const) {
		const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(collection([item()])) });
		const original = f.favorites().items[0]!;
		const { TrashSnapshotStore } = await import("../src/services/TrashSnapshotStore");
		const snapshots = new TrashSnapshotStore(f.app, "Monthly");
		let restoration = false;
		const destination = "NewDaily/" + DATE + ".md";
		const trash = new IndependentTrashService(f.app, snapshots, {
			getLogicalDateForPath: () => DATE,
			getOriginalDailyFile: async () => null,
			getDailyFileForDate: async () => f.app.vault.create(destination, "## Memos\n"),
			updateCatalogPartition: f.index, refreshCatalogPaths: f.index,
			onDailyConfirmed: (result, target, anchors, snapshotId, restored) => {
				if (snapshotId && (scenario !== "historical" || restoration)) f.service.trashConfirmed(snapshotId, result, target, anchors, restored);
			},
		}, f.gateway);
		const held = deferred(), entered = deferred();
		const blocker = f.store.run(async () => { entered.resolve(); await held.promise; });
		await entered.promise;
		const reloading = scenario === "reloading" || scenario === "cancelled-during-reload";
		if (reloading) {
			const selection = f.store.select();
			f.store.fileChanged(FILE);
			assert.ok(selection);
			assert.equal(f.store.select(), selection);
		}
		const replacement = scenario === "cancelled-during-reload" ? { ...original, favoriteId: randomUUID() } : original;
		let deleted;
		try {
			deleted = await trash.delete((await f.readSource()).observations[0]!);
			if (replacement !== original) f.vault.replace(FILE, JSON.stringify({ ...f.favorites(), items: [replacement] }));
		} finally {
			held.resolve();
			await blocker;
		}
		await f.drain();
		f.setDailyPrefix("NewDaily/");
		restoration = true;
		const result = await trash.restore(await snapshots.read(deleted.snapshotId));
		assert.equal(result.state, "restored");
		await f.service.resolve(destination);
		await f.drain();
		const follows = scenario === "confirmed" || scenario === "reloading";
		assert.equal(f.favorites().items[0]!.sourcePath, follows ? destination : DAILY, scenario);
		assert.equal(f.favorites().items[0]!.favoriteId, replacement.favoriteId);
		assert.equal(f.favorites().items[0]!.starredAt, original.starredAt);
	}
});

async function importTrash() {
	await ensureObsidianStub();
	return import("../src/services/IndependentTrashService");
}

test("Favorites query keeps same-revision candidates, combines search and tags, and pages over the Catalog lookup bound", async () => {
	const latest = "Daily/2026-11-19.md";
	const latestItems = Array.from({ length: 165 }, (_, i) => item("b" + i, latest));
	const older = item();
	const body = "## Memos\n" + latestItems.map(record => "- 10:00 first #work ^" + record.blockId + "\n").join("")
		+ "- 12:00 first #work ^unstarred\n";
	const f = await fixture({ [DAILY]: anchoredBody, [latest]: body, [FILE]: JSON.stringify(collection([...latestItems, older])) });
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { queryFavorites, countFavorites } = await import("../src/services/FavoriteQuery");
	const catalog = new MemoCatalogService(new IndexedDbMemoCatalogStore("favorites", { factory: new IDBFactory(), keyRange: IDBKeyRange }));
	const read = new CatalogReadService({ catalog });
	for (const path of [DAILY, latest]) {
		const source = await f.readSource(path);
		await catalog.replaceFile({ ...source, blockAnchors: { ...source.blockAnchors }, inventory: {
			sourcePath: path, logicalDate: source.logicalDate, mtime: 1, size: f.vault.read(path)!.length,
		}, parserVersion: 1, settingsFingerprint: "test", auditedAt: 1 });
	}
	await catalog.getStore().setCoverage({ kind: "complete", coveredFromDate: DATE, pendingFileCount: 0, coveredFileCount: 2, totalFileCount: 2 });
	const query = { text: "first", tags: ["work"], fromDate: DATE, limit: 25 };
	let page = await queryFavorites(read, f.service, query);
	assert.equal(page.items.length, 25);
	assert.ok(page.nextCursor);
	const signal = new AbortController().signal;
	assert.equal(await countFavorites(read, f.service, query, page, signal), 166);
	assert.equal(await countFavorites(read, f.service, { ...query, toDate: DATE }, page, signal), 1);
	assert.equal(await countFavorites(read, f.service, { ...query, tags: ["home"] }, page, signal), 0);
	const handles: string[] = [];
	for (;;) {
		assert.equal(page.invalidated, false);
		handles.push(...page.items.map(memo => memo.observation.observationKey));
		if (!page.nextCursor) break;
		page = await queryFavorites(read, f.service, { ...query, cursor: page.nextCursor });
	}
	assert.equal(handles.length, 166);
	assert.equal(new Set(handles).size, 166);
	assert.ok(handles[0]?.startsWith(latest));
	assert.ok(handles[165]?.startsWith(DAILY));
	assert.equal(page.favoriteProgress.matched, 166);
	const filteredOut = await queryFavorites(read, f.service, { ...query, tags: ["home"] });
	assert.equal(filteredOut.items.length, 0);
	f.vault.replace(DAILY, anchoredBody.replace("first", "changed"));
	f.service.sourceChanged(DAILY, "change");
	assert.equal(await countFavorites(read, f.service, query, page, signal), null);
	await assert.rejects(countFavorites(read, f.service, query, page, AbortSignal.abort()), { name: "AbortError" });
	const stale = await queryFavorites(read, f.service, { ...query, toDate: DATE });
	assert.equal(stale.items.length, 0);
	assert.equal(stale.favoriteProgress.waiting, 1);
	catalog.close();
});

test("starred order consumes candidates once across empty batches and pages, with Daily filters and stable ties", async t => {
	const latest = "Daily/2026-11-19.md";
	const newest = { ...item("a", DAILY), starredAt: "2026-11-19T01:00:00.999Z" };
	const sameSecond = { ...item("a", latest), starredAt: "2026-11-19T01:00:00.002Z" };
	const tiedFirst = { ...item("b", DAILY), favoriteId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
		starredAt: sameSecond.starredAt };
	const tiedSecond = { ...item("b", latest), favoriteId: "BBBBBBBB-BBBB-4BBB-BBBB-BBBBBBBBBBBB",
		starredAt: sameSecond.starredAt };
	sameSecond.favoriteId = "cccccccc-cccc-4ccc-cccc-cccccccccccc";
	const older = { ...item("c", DAILY), starredAt: "2026-11-19T01:00:00.001Z" };
	const misses = Array.from({ length: 130 }, (_, idx) => ({ ...item("miss" + idx, latest),
		starredAt: "2026-11-20T01:00:00.001Z" }));
	const persisted = [older, tiedSecond, sameSecond, ...misses, newest, tiedFirst];
	const files: Record<string, string> = {
		[DAILY]: "- 10:00 needle #work ^a\n- 10:00 needle #work ^b\n- 10:00 needle #work ^c\n",
		[latest]: "- 10:00 needle #work ^a\n- 10:00 needle #work ^b\n"
			+ misses.map(({ blockId }) => "- 10:00 other #work ^" + blockId + "\n").join(""),
	};
	const f = await fixture({ ...files, [FILE]: JSON.stringify(collection(persisted)) });
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { queryFavorites, countFavorites } = await import("../src/services/FavoriteQuery");
	const catalog = new MemoCatalogService(new IndexedDbMemoCatalogStore("starred-order", { factory: new IDBFactory(), keyRange: IDBKeyRange }));
	t.after(() => catalog.close());
	const read = new CatalogReadService({ catalog });
	const index = async (path: string) => {
		const source = await f.readSource(path);
		await catalog.replaceFile({ ...source, blockAnchors: { ...source.blockAnchors }, inventory: {
			sourcePath: path, logicalDate: source.logicalDate, mtime: 1, size: f.vault.read(path)!.length,
		}, parserVersion: 1, settingsFingerprint: "test", auditedAt: 1 });
	};
	for (const path of [DAILY, latest]) await index(path);
	await catalog.getStore().setCoverage({ kind: "complete", coveredFromDate: DATE, pendingFileCount: 0, coveredFileCount: 2, totalFileCount: 2 });
	const query = { text: "needle", tags: ["work"], fromDate: DATE, limit: 2 };
	const first = await queryFavorites(read, f.service, query, undefined, "starred");
	assert.equal(first.items.length, 0);
	assert.ok(first.nextCursor);
	assert.equal((await queryFavorites(read, f.service, { ...query, cursor: first.nextCursor })).invalidated, true);
	let page = first;
	const actual = [];
	while (page.nextCursor) {
		page = await queryFavorites(read, f.service, { ...query, cursor: page.nextCursor }, undefined, "starred");
		assert.equal(page.invalidated, false);
		actual.push(...page.items.map(memo => memo.favorite));
	}
	assert.deepEqual(actual, [newest, tiedFirst, tiedSecond, sameSecond, older].map(({ favoriteId, starredAt }) => ({ favoriteId, starredAt })));
	assert.equal(page.favoriteProgress.located, persisted.length);
	assert.equal(page.favoriteProgress.matched, await countFavorites(read, f.service, query, page, new AbortController().signal));
	const dateFilter = { ...query, toDate: DATE, limit: 100 };
	const note = await queryFavorites(read, f.service, dateFilter);
	let starred = await queryFavorites(read, f.service, dateFilter, undefined, "starred");
	assert.ok(starred.nextCursor);
	starred = await queryFavorites(read, f.service, { ...dateFilter, cursor: starred.nextCursor }, undefined, "starred");
	assert.deepEqual(new Set(note.items.map(memo => memo.favorite?.favoriteId)), new Set(starred.items.map(memo => memo.favorite?.favoriteId)));
	for (const sort of ["note", "starred"] as const) {
		const conflict = await queryFavorites(read, f.service, { ...query, toDate: "2026-11-17" }, undefined, sort);
		assert.equal(conflict.nextCursor, null);
		assert.equal(conflict.favoriteProgress.matched, 0);
		assert.equal(conflict.favoriteProgress.waiting, 0);
	}
	const bytes = f.vault.read(FILE)!;
	f.vault.remove(FILE);
	await f.rawCreate(FILE, bytes);
	await f.drain();
	assert.equal((await queryFavorites(read, f.service, { ...query, cursor: first.nextCursor }, undefined, "starred")).invalidated, true);
	const renamedDate = "2026-11-20", renamed = `Daily/${renamedDate}.md`;
	await renameDaily(f, renamed);
	await f.service.resolve(renamed);
	await f.drain();
	await index(renamed);
	const renamedFilter = { ...query, fromDate: renamedDate, toDate: renamedDate, limit: 100 };
	for (const sort of ["note", "starred"] as const) {
		let result = await queryFavorites(read, f.service, renamedFilter, undefined, sort);
		const ids = result.items.map(memo => memo.favorite?.favoriteId);
		while (result.nextCursor) {
			result = await queryFavorites(read, f.service, { ...renamedFilter, cursor: result.nextCursor }, undefined, sort);
			ids.push(...result.items.map(memo => memo.favorite?.favoriteId));
		}
		assert.deepEqual(new Set(ids), new Set([newest.favoriteId, tiedFirst.favoriteId, older.favoriteId]));
		assert.equal(result.favoriteProgress.matched, 3);
	}
});

test("a Catalog date read failure keeps the storage-unavailable result after a healthy metadata read", async t => {
	const f = await fixture({ [DAILY]: anchoredBody, [FILE]: JSON.stringify(collection([item()])) });
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { queryFavorites } = await import("../src/services/FavoriteQuery");
	const catalog = new MemoCatalogService(new IndexedDbMemoCatalogStore("favorites-read-failure", { factory: new IDBFactory(), keyRange: IDBKeyRange }));
	const read = new CatalogReadService({ catalog });
	try {
		const source = await f.readSource();
		await catalog.replaceFile({ ...source, blockAnchors: { ...source.blockAnchors }, inventory: {
			sourcePath: DAILY, logicalDate: DATE, mtime: 1, size: anchoredBody.length,
		}, parserVersion: 1, settingsFingerprint: "test", auditedAt: 1 });
		await catalog.getStore().setCoverage({ kind: "complete", coveredFromDate: DATE, pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 });
		const before = await queryFavorites(read, f.service, { limit: 25 });
		assert.equal(before.items.length, 1);
		assert.ok(before.catalogRevision > 0);
		const query = catalog.query.bind(catalog);
		t.mock.method(catalog, "query", async (request: Parameters<typeof query>[0], signal?: AbortSignal) => {
			if (request.fromDate === DATE) throw new Error("Catalog date read failed");
			return query(request, signal);
		});
		const result = await queryFavorites(read, f.service, { limit: 25 });
		assert.equal(result.readState, "storage_unavailable");
		assert.deepEqual(result.items, []);
		assert.equal(result.nextCursor, null);
		assert.equal(result.favoriteProgress.persisted, 1);
	} finally {
		read.relations.dispose();
		catalog.close();
		f.service.dispose();
	}
});

test("记录统计按当前 Daily 日期计算任务 Memo 与收藏，覆盖跨年周、闰日和未归期收藏", { timeout: 10000 }, async t => {
	const dates = ["2024-02-29", "2025-12-31", "2026-01-01", "2026-01-04", "2026-01-05"];
	const paths = dates.map(date => `Daily/${date}.md`);
	const task = "- 10:00:00 Task\n\t- [ ] first\n\t- [x] second\n";
	const initial = Object.fromEntries(paths.map(path => [path, task]));
	initial[paths[0]!] = task + task;
	initial[paths[1]!] = task.replace("Task", "Task ^a");
	initial[paths[2]!] = "- 11:00 B ^b\n\t```md\n\t- [ ] example\n\t```\n";
	const favorites = [
		{ ...item("a", paths[1]), memoTime: "10:00:00", starredAt: "2026-01-06T00:00:00.000Z" },
		{ ...item("b", paths[2]), memoTime: "11:00", starredAt: "2026-01-06T00:00:00.000Z" },
	];
	initial[FILE] = JSON.stringify(collection(favorites));
	const f = await fixture(initial);
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { RecordStatsService } = await import("../src/services/RecordStatsService");
	const { RecordStatsCountsController } = await import("../src/ui/RecordStatsCountsController");
	const catalog = new MemoCatalogService(new InMemoryMemoCatalogStore());
	const read = new CatalogReadService({ catalog });
	const stats = new RecordStatsService();
	const counts = new RecordStatsCountsController();
	try {
		for (const path of paths) {
			const source = await f.readSource(path);
			await catalog.replaceFile({ ...source, blockAnchors: { ...source.blockAnchors }, inventory: {
				sourcePath: path, logicalDate: source.logicalDate, mtime: 1, size: initial[path]!.length,
			}, parserVersion: 1, settingsFingerprint: "test", auditedAt: 1 });
		}
		const store = catalog.getStore();
		await store.setCoverage({ kind: "complete", coveredFromDate: dates[0]!, pendingFileCount: 0,
			coveredFileCount: paths.length, totalFileCount: paths.length });
		const catalogRevision = await store.getCatalogRevision();
		const source = String(catalogRevision);
		assert.equal(await stats.prepareFromSource(source, current => read.buildRecordStats(async () => {}, current)), true);
		async function count(view: "week" | "month" | "year", date: Date) {
			const selected = stats.select(view, date)!;
			return new Promise<import("../src/ui/RecordStatsCountsController").RecordStatsCounts>(resolve => {
				const sync = () => {
					const result = counts.read({ source, selected, catalogRevision, read, favorites: f.service,
						yieldToUi: async () => {}, isCurrent: () => true, onUpdate: sync });
					if (result.things !== undefined && result.favorites !== undefined) resolve(result);
				};
				sync();
			});
		}
		const recoveryPath = paths[1]!;
		const readVault = f.vault.read.bind(f.vault);
		let sourceUnavailable = true;
		t.mock.method(f.vault, "read", (path: string) => {
			if (path === recoveryPath && sourceUnavailable) throw new Error("Temporary Daily read failure");
			return readVault(path);
		});
		const countReads = t.mock.method(read, "count");
		const refreshes: (readonly string[] | undefined)[] = [];
		const unsubscribe = f.service.subscribe((refresh, paths) => { if (refresh) refreshes.push(paths); });

		const week = new Date(2026, 0, 1);
		assert.deepEqual(await count("week", week), { things: 2, favorites: null });
		await f.service.retry(false);
		assert.equal((await f.service.resolve(recoveryPath)).status, "waiting");
		assert.deepEqual(refreshes, []);
		sourceUnavailable = false;
		await f.service.retry(false);
		assert.equal((await f.service.resolve(recoveryPath)).status, "ready");

		assert.deepEqual(refreshes, [[recoveryPath]]);
		assert.equal(await store.getCatalogRevision(), catalogRevision);
		assert.deepEqual(await count("week", week), { things: 2, favorites: 2 });
		assert.equal(countReads.mock.calls.filter(call => call.arguments[0]?.hasTask).length, 1);
		unsubscribe();

		const periods = [
			["week", new Date(2026, 0, 1), 2, 2],
			["week", new Date(2026, 0, 5), 1, 0],
			["month", new Date(2025, 11, 31), 1, 1],
			["year", new Date(2025, 11, 31), 1, 1],
			["month", new Date(2026, 0, 1), 2, 1],
			["year", new Date(2026, 0, 1), 2, 1],
			["month", new Date(2024, 1, 1), 2, 0],
		] as const;
		for (const [view, date, things, favorites] of periods) {
			assert.deepEqual(await count(view, date), { things, favorites });
		}
		f.vault.replace(FILE, JSON.stringify({ ...f.favorites(), items: [favorites[0]!] }));
		f.store.fileChanged(FILE);
		await f.drain();
		assert.deepEqual(await count("week", new Date(2026, 0, 1)), { things: 2, favorites: 1 });
		f.vault.replace(FILE, JSON.stringify({ ...f.favorites(), items: [item("a", "Unknown.md")] }));
		f.store.fileChanged(FILE);
		await f.drain();
		assert.deepEqual(await count("week", new Date(2026, 0, 1)), { things: 2, favorites: null });
		assert.deepEqual(await count("month", new Date(2026, 1, 1)), { things: 0, favorites: 0 });
	} finally {
		counts.clear();
		f.service.dispose();
		catalog.close();
	}
});

test("拾星查询在空批次也返回日期续页，同一范围可继续找到较早的命中", async t => {
	const paths = Array.from({ length: 73 }, (_, day) =>
		`Daily/${new Date(Date.UTC(2026, 6, 1 + day)).toISOString().slice(0, 10)}.md`);
	const files = Object.fromEntries(paths.map((path, index) => [path, `- 10:00 ${index === 0 ? "needle" : "other"} ^first\n`]));
	const f = await fixture({ ...files, [FILE]: JSON.stringify(collection(paths.map(path => item("first", path)))) });
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { queryFavorites } = await import("../src/services/FavoriteQuery");
	const catalog = new MemoCatalogService(new InMemoryMemoCatalogStore());
	t.after(() => catalog.close());
	const read = new CatalogReadService({ catalog });
	for (const path of paths) {
		const source = await f.readSource(path);
		await catalog.replaceFile({ ...source, blockAnchors: { ...source.blockAnchors }, inventory: {
			sourcePath: path, logicalDate: source.logicalDate, mtime: 1, size: files[path].length,
		}, parserVersion: 1, settingsFingerprint: "test", auditedAt: 1 });
	}

	const resolve = t.mock.method(f.service, "resolve");
	const query = { text: "needle", limit: 30 };
	const first = await queryFavorites(read, f.service, query);
	assert.equal(first.items.length, 0);
	assert.ok(first.nextCursor);
	assert.equal(first.nextCursor.catalog, null);
	const checked = first.favoriteProgress.located;
	assert.ok(checked > 0 && checked < paths.length);
	assert.equal(resolve.mock.callCount(), checked);
	assert.equal((await queryFavorites(read, f.service, { ...query, text: "other", cursor: first.nextCursor })).invalidated, true);
	let page = first;
	for (let request = 0; page.nextCursor && request < paths.length; request++) {
		const calls = resolve.mock.callCount();
		page = await queryFavorites(read, f.service, { ...query, cursor: page.nextCursor });
		assert.equal(page.invalidated, false);
		assert.ok(resolve.mock.callCount() - calls <= checked);
	}
	assert.equal(page.nextCursor, null);
	assert.equal(resolve.mock.callCount(), paths.length);
	assert.deepEqual(page.items.map(memo => memo.sourcePath), [paths[0]]);
	assert.equal(page.favoriteProgress.matched, 1);

	f.service.sourceChanged(paths[0]!, "change");
	assert.equal((await queryFavorites(read, f.service, { ...query, cursor: first.nextCursor })).invalidated, true);
});
