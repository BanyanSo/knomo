import assert from "node:assert/strict";
import test from "node:test";
import type { App, CachedMetadata, MarkdownView, TFile } from "obsidian";
import { ensureObsidianStub } from "./helpers/obsidianStub";

test("A11: 分享卡导出对带 #invert 的图片仍解析原图且不附加模板反色", async () => {
	await ensureObsidianStub();
	const { TFile } = await import("obsidian");
	const { createShareCardSnapshot, getShareCardImagePaths } = await import("../src/ui/share/ShareCardContent");
	const { loadShareCardImage } = await import("../src/ui/share/ShareCardResources");

	const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const imageFile = Object.assign(new TFile(), {
		path: "Assets/a.png",
		name: "a.png",
		basename: "a",
		extension: "png",
		stat: { mtime: 100, size: pngBytes.byteLength, ctime: 0 },
	}) as unknown as TFile;
	const hashNameImageFile = Object.assign(new TFile(), {
		path: "Assets/issue#1.png",
		name: "issue#1.png",
		basename: "issue#1",
		extension: "png",
		stat: { mtime: 100, size: pngBytes.byteLength, ctime: 0 },
	}) as unknown as TFile;

	const resolvedCalls: string[] = [];
	const app = {
		metadataCache: {
			getFirstLinkpathDest: (target: string) => {
				resolvedCalls.push(target);
				if (target === "a.png") return imageFile;
				if (target === "issue#1.png") return hashNameImageFile;
				return null;
			},
		},
		vault: {
			readBinary: async (file: TFile) => {
				assert.ok(file === imageFile || file === hashNameImageFile);
				return pngBytes.buffer.slice(0);
			},
		},
	} as unknown as App;

	const snapshot = createShareCardSnapshot({
		id: "memo-1",
		createdAt: "2026-06-15T10:00:00",
		updatedAt: "2026-06-15T10:00:00",
		contentSnapshot: "![[a.png]] ![[a.png#invert]] ![[a.png#invert|300]] ![](a.png#invert) ![](a.png#center#invert) ![[issue\\#1.png]] ![[issue\\#1.png#invert]] ![](issue\\#1.png) ![](issue\\#1.png#invert)",
		contentHash: "hash",
		status: "active",
		dailyRef: { path: "Daily/2026-06-15.md", heading: "## Memos", lineNumberHint: 2 },
	} as never, "zh-CN");

	const paths = getShareCardImagePaths(snapshot);
	assert.deepEqual(paths, [
		"a.png",
		"a.png",
		"a.png",
		"a.png#invert",
		"a.png#center#invert",
		"issue#1.png",
		"issue#1.png",
		"issue#1.png",
		"issue#1.png#invert",
	]);

	const controller = new AbortController();
	for (const path of paths) {
		const blob = await loadShareCardImage(app, path, "Daily/2026-06-15.md", controller.signal);
		assert.equal(blob.type, "image/png");
		assert.equal(blob.size, pngBytes.byteLength);
	}
	assert.ok(resolvedCalls.includes("issue#1.png"), "文件名含 # 的图片应先按完整文件名命中，不得被误截断");
});

test("A12: 宿主批量重命名父子标签后，Catalog 统计、列表、同文独立性与可选标签均更新，旧筛选不猜测映射且可清除或重选", async () => {
	await ensureObsidianStub();
	const { Component, TFile, TFolder } = await import("obsidian");
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { VaultTagIndex } = await import("../src/services/VaultTagIndex");
	const { KnomoViewStateController } = await import("../src/ui/KnomoViewStateController");
	const { buildTagTree } = await import("../src/utils/tagTree");

	const dailyPath = "Journal/2026-08-09.md";
	const initialContent = [
		"## Memos",
		"- 09:00 重复正文 #work/sub",
		"- 09:05 重复正文 #work/sub",
		"- 09:10 父级记录 #work",
	].join("\n") + "\n";
	const renamedContent = [
		"## Memos",
		"- 09:00 重复正文 #project/sub",
		"- 09:05 重复正文 #project/sub",
		"- 09:10 父级记录 #project",
	].join("\n") + "\n";

	const file = Object.assign(new TFile(), {
		path: dailyPath,
		name: "2026-08-09.md",
		basename: "2026-08-09",
		extension: "md",
	}) as unknown as TFile;
	let currentContent = initialContent;
	file.stat = { mtime: 100, size: new TextEncoder().encode(currentContent).byteLength, ctime: 0 };

	const root = Object.assign(new TFolder(), { path: "", name: "", children: [] as unknown[] });
	const journalFolder = Object.assign(new TFolder(), { path: "Journal", name: "Journal", children: [file] });
	root.children.push(journalFolder);

	const vaultListeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const metadataListeners = new Map<string, Array<(...args: unknown[]) => void>>();
	let currentCache: CachedMetadata = { allTags: ["#work/sub", "#work"] } as unknown as CachedMetadata;

	const onMap = (map: Map<string, Array<(...args: unknown[]) => void>>) =>
		(name: string, callback: (...args: unknown[]) => void) => {
			const list = map.get(name) ?? [];
			list.push(callback);
			map.set(name, list);
			return {};
		};
	const emitMap = (map: Map<string, Array<(...args: unknown[]) => void>>, name: string, ...args: unknown[]) => {
		for (const listener of map.get(name) ?? []) listener(...args);
	};

	const app = {
		workspace: {
			layoutReady: true,
			containerEl: {
				doc: {
					visibilityState: "visible",
					hidden: false,
					addEventListener() {},
					removeEventListener() {},
				},
				win: {
					setTimeout: globalThis.setTimeout.bind(globalThis),
					clearTimeout: globalThis.clearTimeout.bind(globalThis),
				},
			},
		},
		vault: {
			getRoot: () => root,
			getConfig: () => [],
			offref() {},
			getMarkdownFiles: () => [file],
			getAbstractFileByPath: (path: string) => path === dailyPath ? file : path === "Journal" ? journalFolder : path === "" ? root : null,
			readBinary: async () => new TextEncoder().encode(currentContent).buffer,
			adapter: {
				exists: async (path: string) => path === dailyPath || path === "Journal",
			},
			on: onMap(vaultListeners),
		},
		metadataCache: {
			getFileCache: (target: TFile) => target === file ? currentCache : null,
			updateUserIgnoreFilters() {},
			isUserIgnored: () => false,
			on: onMap(metadataListeners),
		},
	} as unknown as App;

	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const coordinator = new CatalogIndexCoordinator(
		app,
		catalog,
		new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
	);
	const owner = new Component();
	owner.load();
	coordinator.start(owner);

	const tagIndex = new VaultTagIndex(app);
	tagIndex.load();

	const viewState = new KnomoViewStateController();
	try {
		await coordinator.initialize();
		await coordinator.waitForIdle();

		// 初始状态：两条同文 Memo 各自独立、父子标签计数正确、可选标签就绪
		const beforeMemos = await catalog.query({ tags: ["work/sub"], limit: 20 });
		assert.equal(beforeMemos.items.length, 2, "同文 Memo 不得合并");
		const beforeAgg = await catalog.readAggregateSnapshot();
		const beforeTagCounts = beforeAgg.aggregates.reduce<Record<string, number>>((acc, agg) => {
			for (const [key, count] of Object.entries(agg.tagMemoCounts)) acc[key] = (acc[key] ?? 0) + count;
			return acc;
		}, {});
		assert.deepEqual(beforeTagCounts, { work: 1, "work/sub": 2 });
		const beforeTree = buildTagTree(Object.entries(beforeTagCounts).map(([key, count]) => ({ key, name: key, count })));
		assert.equal(beforeTree.length, 1);
		assert.equal(beforeTree[0]!.key, "work");
		assert.equal(beforeTree[0]!.count, 3);
		assert.equal(beforeTree[0]!.children[0]!.key, "work/sub");
		assert.equal(beforeTree[0]!.children[0]!.count, 2);
		const beforeSuggestions = await tagIndex.ensureReady();
		assert.deepEqual([...beforeSuggestions.suggestions].sort(), ["work", "work/sub"]);

		// 用户当前选中旧子标签 #work/sub
		viewState.activeTag = "work/sub";
		viewState.activeTagKey = "work/sub";

		// 模拟宿主批量重命名父子标签 #work -> #project
		currentContent = renamedContent;
		file.stat = { mtime: 200, size: new TextEncoder().encode(currentContent).byteLength, ctime: 0 };
		currentCache = { allTags: ["#project/sub", "#project"] } as unknown as CachedMetadata;
		emitMap(vaultListeners, "modify", file);
		emitMap(metadataListeners, "changed", file, currentContent, currentCache);
		await coordinator.waitForIdle();

		// 1. 旧筛选结果变为空，但状态不静默猜测映射到 #project/sub
		assert.equal(viewState.activeTagKey, "work/sub");
		const staleQuery = await catalog.query({ tags: [viewState.activeTagKey], limit: 20 });
		assert.equal(staleQuery.items.length, 0);

		// 2. 新父子标签计数无重复，两条同文 Memo 依然独立
		const afterAgg = await catalog.readAggregateSnapshot();
		const afterTagCounts = afterAgg.aggregates.reduce<Record<string, number>>((acc, agg) => {
			for (const [key, count] of Object.entries(agg.tagMemoCounts)) acc[key] = (acc[key] ?? 0) + count;
			return acc;
		}, {});
		assert.deepEqual(afterTagCounts, { project: 1, "project/sub": 2 });
		const afterTree = buildTagTree(Object.entries(afterTagCounts).map(([key, count]) => ({ key, name: key, count })));
		assert.equal(afterTree.length, 1);
		assert.equal(afterTree[0]!.key, "project");
		assert.equal(afterTree[0]!.count, 3);
		assert.equal(afterTree[0]!.children[0]!.key, "project/sub");
		assert.equal(afterTree[0]!.children[0]!.count, 2);
		const projectSubMemos = await catalog.query({ tags: ["project/sub"], limit: 20 });
		assert.equal(projectSubMemos.items.length, 2, "批量重命名后同文 Memo 仍为独立 occurrence");
		assert.notEqual(projectSubMemos.items[0]!.observationKey, projectSubMemos.items[1]!.observationKey);

		// 3. VaultTagIndex 可选标签已同步更新
		const afterSuggestions = await tagIndex.ensureReady();
		assert.deepEqual([...afterSuggestions.suggestions].sort(), ["project", "project/sub"]);

		// 4. 旧失效筛选可通过清除筛选正常退出，回到全部活动笔记
		const cleared = viewState.clearScopedFilters();
		assert.equal(cleared.type, "changed");
		assert.equal(viewState.activeTagKey, null);
		assert.equal(viewState.activeTag, null);
		const allMemos = await catalog.query({ limit: 20 });
		assert.equal(allMemos.items.length, 3);
	} finally {
		tagIndex.unload();
		owner.unload();
	}
});

test("A12: 库外文件 TExternalFile（含旧版无该类型导出）不被当作库内正文、索引、标签、编辑器或附件", async () => {
	await ensureObsidianStub();
	const obsidian = await import("obsidian");
	const { Component, MarkdownView: StubMarkdownView, TFile, TFolder } = obsidian;
	const TExternalFile = (obsidian as unknown as {
		TExternalFile: new (path?: string, realPath?: string) => TFile & { getRealPath(): string };
	}).TExternalFile;
	const makeVaultFile = (path: string) => {
		const name = path.split("/").pop() ?? "";
		const dot = name.lastIndexOf(".");
		return Object.assign(new TFile(), {
			path,
			name,
			basename: dot === -1 ? name : name.slice(0, dot),
			extension: dot === -1 ? "" : name.slice(dot + 1),
			stat: { mtime: 0, size: 0, ctime: 0 },
		}) as unknown as TFile;
	};
	const { isExternalFile, isVaultFile } = await import("../src/utils/vault");
	const { getPreferredComposerSourcePath } = await import("../src/ui/ComposerSourcePath");
	const { ImageResourceCache } = await import("../src/ui/ImageResourceCache");
	const { validateComposerImages } = await import("../src/ui/validateComposerImages");
	const { loadShareCardImage } = await import("../src/ui/share/ShareCardResources");
	const { VaultTagIndex } = await import("../src/services/VaultTagIndex");
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { DailyMemoWriteGateway } = await import("../src/services/DailyMemoWriteGateway");

	const vaultDaily = makeVaultFile("Journal/2026-08-09.md");
	const externalDaily = new TExternalFile("Journal/2026-08-10.md", "C:/external/2026-08-10.md");
	const externalImage = new TExternalFile("Assets/outside.png", "C:/external/outside.png");
	// 模拟旧版无 TExternalFile 导出但对象含 getRealPath 的情形
	const legacyExternalLike = Object.assign(makeVaultFile("Journal/2026-08-11.md"), {
		getRealPath: () => "C:/external/2026-08-11.md",
	});

	assert.equal(externalDaily instanceof TFile, true, "确认前提：TExternalFile 继承自 TFile");
	assert.equal(isExternalFile(vaultDaily), false);
	assert.equal(isVaultFile(vaultDaily), true);
	assert.equal(isExternalFile(externalDaily), true);
	assert.equal(isVaultFile(externalDaily), false);
	assert.equal(isExternalFile(legacyExternalLike), true);
	assert.equal(isVaultFile(legacyExternalLike), false);

	// 兼容旧版宿主缺少 TExternalFile 导出时仍不抛错
	const obsidianModule = require("obsidian") as Record<string, unknown>;
	const originalCtor = obsidianModule.TExternalFile;
	try {
		obsidianModule.TExternalFile = undefined;
		assert.equal(isExternalFile(vaultDaily), false);
		assert.equal(isVaultFile(vaultDaily), true);
		assert.equal(isExternalFile(legacyExternalLike), true);
		assert.equal(isVaultFile(legacyExternalLike), false);
	} finally {
		obsidianModule.TExternalFile = originalCtor;
	}

	// 1. Composer 来源路径忽略库外活动文件
	assert.equal(getPreferredComposerSourcePath({
		todayDailyNotePath: null,
		activeFile: externalDaily,
	}), null);
	assert.equal(getPreferredComposerSourcePath({
		todayDailyNotePath: null,
		activeFile: vaultDaily,
	}), "Journal/2026-08-09.md");

	// 2. 附件缓存、图片发送校验与分享导出拒绝库外图片
	const attachmentApp = {
		metadataCache: {
			getFirstLinkpathDest: () => externalImage,
		},
		vault: {
			getResourcePath: () => "app://should-not-resolve",
			readBinary: async () => new Uint8Array([1, 2, 3]).buffer,
		},
	} as unknown as App;
	const imageCache = new ImageResourceCache();
	assert.equal(imageCache.get("Journal/2026-08-09.md", "outside.png", attachmentApp).missing, true);
	assert.throws(() => validateComposerImages(
		attachmentApp,
		[{ from: 0, to: 16, link: "![[outside.png]]", path: "Assets/outside.png", sourcePath: "Journal/2026-08-09.md" }],
		"Journal/2026-08-09.md",
	));
	await assert.rejects(
		loadShareCardImage(attachmentApp, "outside.png", "Journal/2026-08-09.md", new AbortController().signal),
		(error: unknown) => (error as { reason?: string })?.reason === "image",
	);

	// 3. VaultTagIndex 忽略库外文件的扫描与 changed 事件
	const tagCallbacks = new Map<string, (...args: unknown[]) => void>();
	const tagApp = {
		workspace: {
			containerEl: {
				win: {
					setTimeout: globalThis.setTimeout.bind(globalThis),
					clearTimeout: globalThis.clearTimeout.bind(globalThis),
				},
			},
		},
		vault: {
			getConfig: () => [],
			offref() {},
			getMarkdownFiles: () => [vaultDaily, externalDaily],
			getAbstractFileByPath: (path: string) => path === vaultDaily.path ? vaultDaily : null,
			on: (name: string, cb: (...args: unknown[]) => void) => { tagCallbacks.set(name, cb); return {}; },
		},
		metadataCache: {
			getFileCache: (file: TFile) => file === vaultDaily
				? ({ allTags: ["#inside"] } as unknown as CachedMetadata)
				: ({ allTags: ["#outside"] } as unknown as CachedMetadata),
			updateUserIgnoreFilters() {},
			isUserIgnored: () => false,
			on: (name: string, cb: (...args: unknown[]) => void) => { tagCallbacks.set(name, cb); return {}; },
		},
	} as unknown as App;
	const tagIndex = new VaultTagIndex(tagApp);
	tagIndex.load();
	try {
		const initial = await tagIndex.ensureReady();
		assert.deepEqual(initial.suggestions, ["inside"]);
		tagCallbacks.get("changed")?.(externalDaily, "", { allTags: ["#leaked"] });
		const after = await tagIndex.ensureReady();
		assert.deepEqual(after.suggestions, ["inside"]);
	} finally {
		tagIndex.unload();
	}

	// 4. CatalogIndexCoordinator 忽略库外 Daily 文件扫描与事件，且不误删已有库内分区
	const vaultDailyBody = "## Memos\n- 09:00 Vault memo\n";
	vaultDaily.stat = { mtime: 10, size: new TextEncoder().encode(vaultDailyBody).byteLength, ctime: 0 };
	externalDaily.stat = { mtime: 10, size: 30, ctime: 0 };
	const root = Object.assign(new TFolder(), { path: "", name: "", children: [] as unknown[] });
	const folder = Object.assign(new TFolder(), { path: "Journal", name: "Journal", children: [vaultDaily] });
	root.children.push(folder);
	const catalogListeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const catalogApp = {
		workspace: {
			layoutReady: true,
			containerEl: {
				doc: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
				win: {
					setTimeout: globalThis.setTimeout.bind(globalThis),
					clearTimeout: globalThis.clearTimeout.bind(globalThis),
				},
			},
		},
		vault: {
			getRoot: () => root,
			getMarkdownFiles: () => [vaultDaily, externalDaily],
			getAbstractFileByPath: (path: string) => path === vaultDaily.path ? vaultDaily : path === "Journal" ? folder : path === "" ? root : null,
			readBinary: async (file: TFile) => {
				if (file === externalDaily) throw new Error("Must not read external file");
				return new TextEncoder().encode(vaultDailyBody).buffer;
			},
			adapter: { exists: async (path: string) => path === vaultDaily.path || path === "Journal" },
			on: (name: string, cb: (...args: unknown[]) => void) => {
				const list = catalogListeners.get(name) ?? [];
				list.push(cb);
				catalogListeners.set(name, list);
				return {};
			},
		},
	} as unknown as App;
	const catalog = new MemoCatalogService(new InMemoryMemoCatalogStore());
	const coordinator = new CatalogIndexCoordinator(
		catalogApp,
		catalog,
		new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
	);
	const owner = new Component();
	owner.load();
	coordinator.start(owner);
	try {
		await coordinator.initialize();
		await coordinator.waitForIdle();
		for (const listener of catalogListeners.get("modify") ?? []) listener(externalDaily);
		for (const listener of catalogListeners.get("delete") ?? []) listener(externalDaily);
		await coordinator.waitForIdle();
		const observations = await catalog.query({ limit: 20 });
		assert.deepEqual(observations.items.map(item => item.sourcePath), [vaultDaily.path]);
	} finally {
		owner.unload();
	}

	// 5. DailyMemoWriteGateway 不把持有 TExternalFile 的活动编辑器当作目标 Daily 编辑器
	const fakeExternalView = Object.assign(Object.create(StubMarkdownView.prototype), {
		file: externalDaily,
		editor: {
			getValue: () => { throw new Error("Must not read external editor"); },
		},
	}) as unknown as MarkdownView;
	const gatewayApp = {
		workspace: {
			getActiveViewOfType: () => fakeExternalView,
		},
		vault: {
			getAbstractFileByPath: () => vaultDaily,
			read: async () => vaultDailyBody,
		},
	} as unknown as App;
	const gateway = new DailyMemoWriteGateway(gatewayApp, new DiaryMemoParser());
	const prepared = await gateway.prepare({
		file: vaultDaily,
		logicalDate: "2026-08-09",
		expectedRevision: null,
		update: (content) => content + "- 10:00 Next\n",
	});
	assert.equal(prepared.file, vaultDaily);
});

test("A12: 桌面端双链右键成功接管时先关闭已打开的 Knomo 卡片菜单、标题菜单与浮标选择器，避免双层叠加", async () => {
	await ensureObsidianStub();
	const { JSDOM } = await import("jsdom");
	const { Platform } = await import("obsidian");
	const { KnomoPopupState } = await import("../src/ui/KnomoPopupState");
	const { KnomoView } = await import("../src/ui/KnomoView");

	const dom = new JSDOM("<a class='internal-link' data-href='Project#Plan' data-knomo-source-path='Daily/2026-06-15.md'>Plan</a>");
	const globals = globalThis as unknown as { Element?: unknown; HTMLAnchorElement?: unknown };
	const hasPrevElement = Object.prototype.hasOwnProperty.call(globalThis, "Element");
	const hasPrevAnchor = Object.prototype.hasOwnProperty.call(globalThis, "HTMLAnchorElement");
	const prevElement = globals.Element;
	const prevAnchor = globals.HTMLAnchorElement;
	const prevIsMobile = Platform.isMobile;
	globals.Element = dom.window.Element;
	globals.HTMLAnchorElement = dom.window.HTMLAnchorElement;
	Platform.isMobile = false;

	try {
		const link = dom.window.document.querySelector("a")!;
		Object.assign(dom.window.Element.prototype, {
			instanceOf(this: Element, ctor: new (...args: never[]) => unknown) { return this instanceof ctor; },
			getAttr(this: Element, name: string) { return this.getAttribute(name); },
		});

		const order: string[] = [];
		const popupState = new KnomoPopupState(() => dom.window as unknown as Window);
		popupState.activeMenuMemoId = "memo-1";
		popupState.scopeMenuOpen = true;

		let shownMenus = 0;
		const view = Object.create(KnomoView.prototype) as Record<string, unknown>;
		Object.assign(view, {
			app: {
				workspace: {
					handleLinkContextMenu: (menu: { showAtMouseEvent: (e: MouseEvent) => unknown }, linktext: string, sourcePath: string) => {
						assert.equal(linktext, "Project#Plan");
						assert.equal(sourcePath, "Daily/2026-06-15.md");
						const originalShow = menu.showAtMouseEvent.bind(menu);
						menu.showAtMouseEvent = (evt: MouseEvent) => {
							order.push("host-menu-show");
							shownMenus += 1;
							return originalShow(evt);
						};
						return true;
					},
				},
			},
			leaf: { id: "leaf-desktop" },
			popupState,
			timeBuoyPickerState: { mobile: false },
			desktopFavoriteSelection: { id: "fav-1" },
			closeTimeBuoyPicker: () => { order.push("close-time-buoy"); view.timeBuoyPickerState = null; },
			syncCardMenuState: () => { order.push("sync-card-menu"); },
			blurCardMenuButton: (memoId: string) => { order.push(`blur-${memoId}`); },
			syncRootState: () => { order.push("sync-root"); },
		});

		let prevented = false;
		const event = {
			target: link,
			preventDefault: () => { prevented = true; },
		} as unknown as MouseEvent;
		(view as { handleMarkdownInternalLinkContextMenu(evt: MouseEvent): void }).handleMarkdownInternalLinkContextMenu(event);

		assert.equal(prevented, true);
		assert.equal(shownMenus, 1);
		assert.equal(popupState.hasOpenPopup(), false);
		assert.equal(view.timeBuoyPickerState, null);
		assert.equal(view.desktopFavoriteSelection, undefined);
		assert.deepEqual(order, [
			"close-time-buoy",
			"sync-card-menu",
			"blur-memo-1",
			"sync-root",
			"host-menu-show",
		]);
	} finally {
		Platform.isMobile = prevIsMobile;
		if (hasPrevElement) globals.Element = prevElement;
		else Reflect.deleteProperty(globalThis, "Element");
		if (hasPrevAnchor) globals.HTMLAnchorElement = prevAnchor;
		else Reflect.deleteProperty(globalThis, "HTMLAnchorElement");
		dom.window.close();
	}
});

test("回归（Bug 4）：TExternalFile 在 MonthlyProjectionCoordinator、KnomoWikiLinkSuggest、KnomoView、FavoriteStore 与 TrashSnapshotStore 中均被拒绝", async () => {
	await ensureObsidianStub();
	const obsidian = await import("obsidian");
	const { Component, TFile } = obsidian;
	const TExternalFile = (obsidian as unknown as {
		TExternalFile: new (path?: string, realPath?: string) => TFile & { getRealPath(): string };
	}).TExternalFile;
	const { MonthlyProjectionCoordinator } = await import("../src/services/MonthlyProjectionCoordinator");
	const { SelfWriteTracker } = await import("../src/services/SelfWriteTracker");
	const { KnomoWikiLinkSuggest } = await import("../src/ui/KnomoWikiLinkSuggest");
	const { KnomoView } = await import("../src/ui/KnomoView");
	const { FavoriteStore } = await import("../src/services/FavoriteStore");
	const { TrashSnapshotStore } = await import("../src/services/TrashSnapshotStore");

	const makeVaultFile = (path: string) => {
		const name = path.split("/").pop() ?? "";
		const dot = name.lastIndexOf(".");
		return Object.assign(new TFile(), {
			path,
			name,
			basename: dot === -1 ? name : name.slice(0, dot),
			extension: dot === -1 ? "" : name.slice(dot + 1),
			stat: { mtime: 1, size: 10, ctime: 1 },
		}) as unknown as TFile;
	};

	const externalDaily = new TExternalFile("Journal/2026-08-10.md", "C:/external/2026-08-10.md");
	const externalMonthly = new TExternalFile("Monthly/2026-08.md", "C:/external/2026-08.md");
	const externalWiki = new TExternalFile("Notes/Plan.md", "C:/external/Plan.md");
	const vaultWiki = makeVaultFile("Vault/Plan.md");

	// 1. MonthlyProjectionCoordinator 忽略库外 modify/create/delete/rename 事件，不触发 readBinary / updateDailyFile
	const monthlyListeners = new Map<string, Array<(...args: unknown[]) => void>>();
	let readBinaryCalls = 0;
	let updateDailyCalls = 0;
	let removeDailyCalls = 0;
	const monthlyApp = {
		workspace: {
			layoutReady: true,
			containerEl: {
				doc: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
				win: {
					setTimeout: globalThis.setTimeout.bind(globalThis),
					clearTimeout: globalThis.clearTimeout.bind(globalThis),
				},
			},
		},
		vault: {
			on: (name: string, cb: (...args: unknown[]) => void) => {
				const list = monthlyListeners.get(name) ?? [];
				list.push(cb);
				monthlyListeners.set(name, list);
				return {};
			},
			offref() {},
			readBinary: async () => { readBinaryCalls += 1; return new ArrayBuffer(0); },
			getAbstractFileByPath: () => null,
		},
	} as unknown as App;
	const coordinator = new MonthlyProjectionCoordinator(monthlyApp, {
		inputBuilder: {
			getMonthlyPeriod: (path: string) => path.startsWith("Monthly/") ? "2026-08" : null,
			usesSharedInventory: () => false,
			updateDailyFile: async () => { updateDailyCalls += 1; return []; },
			removeDailyPath: async () => { removeDailyCalls += 1; return []; },
			getTargetPath: () => "Monthly/2026-08.md",
		} as never,
		selfWriteTracker: new SelfWriteTracker(),
	});
	const owner = new Component();
	owner.load();
	coordinator.start(owner);
	try {
		for (const event of ["modify", "create", "delete"] as const) {
			for (const cb of monthlyListeners.get(event) ?? []) {
				await cb(externalDaily);
				await cb(externalMonthly);
			}
		}
		for (const cb of monthlyListeners.get("rename") ?? []) {
			await cb(externalDaily, "Journal/2026-08-09.md");
		}
		assert.equal(readBinaryCalls, 0, "库外文件事件不得触发 Monthly readBinary");
		assert.equal(updateDailyCalls, 0, "库外文件事件不得触发 updateDailyFile");
		assert.equal(removeDailyCalls, 0, "库外文件删除/重命名不得触发 removeDailyPath");
	} finally {
		owner.unload();
	}

	// 2. KnomoWikiLinkSuggest 排除库外 Markdown 候选，且 getSafeLinktext 在短名命中库外文件时回退全路径
	const suggestApp = {
		vault: {
			getMarkdownFiles: () => [vaultWiki, externalWiki],
			getAbstractFileByPath: (path: string) => path === vaultWiki.path ? vaultWiki : path === externalWiki.path ? externalWiki : null,
			on: () => ({}),
		},
		metadataCache: {
			fileToLinktext: (file: TFile) => file.basename,
			getFirstLinkpathDest: (linktext: string) => {
				if (linktext === "Plan") return externalWiki;
				if (linktext === "Vault/Plan") return vaultWiki;
				return null;
			},
		},
	} as unknown as App;
	const suggest = new KnomoWikiLinkSuggest(suggestApp, {
		value: "",
		selectionStart: 0,
		selectionEnd: 0,
		composer: { readOnly: false, composing: false },
		closest: () => null,
		focus: () => undefined,
		setSelectionRange: () => undefined,
		setAttr: () => undefined,
		getAttr: () => null,
		getAttribute: () => null,
		setAttribute: () => undefined,
		removeAttribute: () => undefined,
	} as never, {
		listboxId: "test-wiki-external",
		getSourcePath: () => "Journal/2026-08-09.md",
		onInputChanged: () => undefined,
		closeTagSuggest: () => undefined,
		registerVaultEvent: () => undefined,
	});
	const filesSnapshot = (suggest as unknown as { getFilesSnapshot(): TFile[] }).getFilesSnapshot();
	assert.deepEqual(filesSnapshot, [vaultWiki], "[[ 双链候选列表必须排除 TExternalFile");
	const safeLink = (suggest as unknown as {
		getSafeLinktext(suggestion: { file: TFile; path: string }, sourcePath: string): string | null;
	}).getSafeLinktext({ file: vaultWiki, path: vaultWiki.path }, "Journal/2026-08-09.md");
	assert.equal(safeLink, "Vault/Plan", "短名解析到库外文件时应安全回退为库内完整路径");
	const externalSafeLink = (suggest as unknown as {
		getSafeLinktext(suggestion: { file: TFile; path: string }, sourcePath: string): string | null;
	}).getSafeLinktext({ file: externalWiki, path: externalWiki.path }, "Journal/2026-08-09.md");
	assert.equal(externalSafeLink, null, "库外文件本身不得生成合法双链");

	// 3. KnomoView.validateRestoredDraft 与 registerConfirmedDailyFileEvents 忽略库外文件
	let viewReadCalls = 0;
	let checkedPaths: string[] = [];
	const viewVaultListeners = new Map<string, (...args: unknown[]) => unknown>();
	const mockView = Object.assign(Object.create(KnomoView.prototype), {
		trashViewClosed: false,
		inputEl: { composer: { capture: () => ({ valid: () => true }) } },
		editingMemo: { catalog: { observationHandle: { sourcePath: externalDaily.path, sourceRevision: "rev-1" } } },
		restoredEditNeedsTarget: false,
		registerEvent: () => undefined,
		checkConfirmedDailyFile: (path: string) => { checkedPaths.push(path); return Promise.resolve(); },
		app: {
			vault: {
				on: (name: string, cb: (...args: unknown[]) => unknown) => { viewVaultListeners.set(name, cb); return {}; },
				getAbstractFileByPath: () => externalDaily,
				read: async () => { viewReadCalls += 1; return "external"; },
			},
		},
	});
	(KnomoView.prototype as unknown as { registerConfirmedDailyFileEvents(): void }).registerConfirmedDailyFileEvents.call(mockView);
	await viewVaultListeners.get("modify")?.(externalDaily);
	await viewVaultListeners.get("delete")?.(externalDaily);
	await viewVaultListeners.get("create")?.(externalDaily);
	await viewVaultListeners.get("rename")?.(externalDaily, "Journal/old.md");
	assert.deepEqual(checkedPaths, [], "库外文件事件不得进入 KnomoView.checkConfirmedDailyFile");
	await (KnomoView.prototype as unknown as { validateRestoredDraft(draft: unknown): Promise<void> }).validateRestoredDraft.call(mockView, {
		editingMemo: mockView.editingMemo,
	});
	assert.equal(viewReadCalls, 0, "恢复草稿校验不得读取 TExternalFile");
	assert.equal(mockView.restoredEditNeedsTarget, true);

	// 4. FavoriteStore 与 TrashSnapshotStore 拒绝将 TExternalFile 当作内部存储文件
	const externalFav = new TExternalFile("Monthly/knomo-favorite.json", "C:/external/knomo-favorite.json");
	const favStore = new FavoriteStore({
		workspace: { layoutReady: true },
		vault: {
			configDir: ".obsidian",
			getAbstractFileByPath: () => externalFav,
			adapter: { exists: async () => true },
			read: async () => { throw new Error("Must not read external favorite"); },
		},
	} as unknown as App, () => "Monthly");
	await assert.rejects(() => (favStore as unknown as { inspect(path: string): Promise<unknown> }).inspect("Monthly/knomo-favorite.json"));

	const externalTrash = new TExternalFile("Monthly/knomo-trash.json", "C:/external/knomo-trash.json");
	const trashStore = new TrashSnapshotStore({
		workspace: { layoutReady: true },
		vault: {
			getAbstractFileByPath: () => externalTrash,
			adapter: { exists: async () => true },
			read: async () => { throw new Error("Must not read external trash"); },
		},
	} as unknown as App, () => "Monthly");
	const trashQuery = await trashStore.query();
	assert.equal(trashQuery.errors.length, 1);
});

test("回归（Bug 5 与 #invert 补齐）：含转义 # 的本地图片在卡片预览中被保留，支持 ![300x200] 双维尺寸且只读快照保留 is-inverted", async () => {
	await ensureObsidianStub();
	const { JSDOM } = await import("jsdom");
	const { TFile } = await import("obsidian");
	const { parseMemoCardPreviewLite, resolveMemoPreviewImages } = await import("../src/ui/MemoCardPreview");
	const { ImageResourceCache } = await import("../src/ui/ImageResourceCache");
	const { renderMemoCardImages, retainReadonlyCardImages } = await import("../src/ui/KnomoCardImages");
	const { attachDomHelpers } = await import("./helpers/domHelpers");

	// 1. 文件名含转义 # 与 %23 的本地图片及 ![300x200](a.png#invert) 双维尺寸正则
	const content = [
		"![[issue\\#1.png#invert]]",
		"![](issue\\#1.png#invert)",
		"![](issue%231.png#invert)",
		"![300x200](a.png#invert)",
		"![remote](https://example.com/pic.png?w=200#invert)",
	].join(" ");
	const lite = parseMemoCardPreviewLite(content);
	assert.equal(lite.text, "");
	assert.deepEqual(lite.imageRefs.map((ref) => ({
		path: ref.path,
		alt: ref.alt,
		invert: ref.invert ?? false,
		isRemote: ref.isRemote,
	})), [
		{ path: "issue#1.png", alt: "", invert: true, isRemote: false },
		{ path: "issue#1.png", alt: "", invert: true, isRemote: false },
		{ path: "issue%231.png", alt: "", invert: true, isRemote: false },
		{ path: "a.png", alt: "", invert: true, isRemote: false },
		{ path: "https://example.com/pic.png?w=200", alt: "remote", invert: true, isRemote: true },
	]);

	const hashImageFile = Object.assign(new TFile(), {
		path: "Assets/issue#1.png",
		name: "issue#1.png",
		basename: "issue#1",
		extension: "png",
		stat: { mtime: 42, size: 10, ctime: 0 },
	}) as unknown as TFile;
	const aImageFile = Object.assign(new TFile(), {
		path: "Assets/a.png",
		name: "a.png",
		basename: "a",
		extension: "png",
		stat: { mtime: 42, size: 10, ctime: 0 },
	}) as unknown as TFile;
	const previewApp = {
		metadataCache: {
			getFirstLinkpathDest: (target: string) => target === "issue#1.png" ? hashImageFile : target === "a.png" ? aImageFile : null,
		},
		vault: {
			getResourcePath: (file: TFile) => `app://${file.path.replace(/#/g, "%23")}`,
		},
	} as unknown as App;
	const resolved = resolveMemoPreviewImages(lite, "Daily/2026-06-15.md", previewApp, new ImageResourceCache());
	assert.equal(resolved.images[0].unresolved, undefined);
	assert.equal(resolved.images[0].resourcePath, "Assets/issue#1.png");
	assert.equal(resolved.images[0].url, "app://Assets/issue%231.png?knomo-mtime=42");
	assert.equal(resolved.images[0].invert, true);
	assert.equal(resolved.images[3].alt, "");
	assert.equal(resolved.images[3].url, "app://Assets/a.png?knomo-mtime=42");

	// 2. retainReadonlyCardImages 在只读过渡快照中保留 is-inverted 类（且非反色图片清除该类）
	const dom = new JSDOM("<!doctype html><body><div id='src'></div><div id='snap'></div></body>");
	attachDomHelpers(dom.window);
	const oldElement = Object.getOwnPropertyDescriptor(global, "HTMLElement");
	Object.defineProperty(global, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });
	try {
		const sourceEl = dom.window.document.getElementById("src")!;
		const memo = { id: "memo-inv", contentSnapshot: "", dailyRef: { path: "Daily/2026-06-15.md" } } as never;
		const rendered = renderMemoCardImages(sourceEl, memo, [
			{ raw: "![[a.png#invert]]", path: "a.png", url: "app://Assets/a.png", resourcePath: "Assets/a.png", isRemote: false, invert: true, start: 0, end: 17 },
			{ raw: "![[b.png]]", path: "b.png", url: "app://Assets/b.png", resourcePath: "Assets/b.png", isRemote: false, invert: false, start: 18, end: 28 },
		], { previewLabel: "Preview", unavailableLabel: "Unavailable" })!;

		for (const item of rendered.loadItems) {
			Object.defineProperty(item.imageEl, "complete", { configurable: true, value: true });
			Object.defineProperty(item.imageEl, "naturalWidth", { configurable: true, value: 120 });
			item.imageEl.setAttribute("src", item.src);
			item.onLoad?.();
		}

		const snapshotEl = sourceEl.cloneNode(true) as HTMLElement;
		// 故意清空第一个快照节点的 is-inverted、给第二个快照节点误加 is-inverted，验证 retainReadonlyCardImages 正确同步
		const snapItems = Array.from(snapshotEl.querySelectorAll<HTMLElement>(".knomo-card-image-item"));
		snapItems[0].classList.remove("is-inverted");
		snapItems[1].classList.add("is-inverted");

		retainReadonlyCardImages(sourceEl, snapshotEl);

		assert.equal(snapItems[0].classList.contains("is-inverted"), true, "反色图片只读快照外层必须保留 is-inverted");
		assert.equal(snapItems[0].querySelector("img")?.classList.contains("is-inverted"), true, "反色图片只读快照 img 必须保留 is-inverted");
		assert.equal(snapItems[1].classList.contains("is-inverted"), false, "非反色图片只读快照外层不得残留 is-inverted");
		assert.equal(snapItems[1].querySelector("img")?.classList.contains("is-inverted"), false, "非反色图片只读快照 img 不得残留 is-inverted");
	} finally {
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});
