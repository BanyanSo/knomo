import test from "node:test";
import assert from "node:assert/strict";
import { fitsPreview, PREVIEW_LINES } from "../src/ui/MemoCardFoldPreview";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { createMemoRenderPlaceholders, makeReadonlyMemoCard } from "../src/ui/MemoRenderPlaceholder";
import type { MemoViewItem } from "../src/types/memoView";

function installObsidianDomHelpers(dom: JSDOM): void {
	Object.assign(dom.window.HTMLElement.prototype, {
		createEl(this: HTMLElement, tag: string, options: { cls?: string; text?: string; attr?: Record<string, string>; prepend?: boolean } = {}) {
			const el = this.ownerDocument.createElement(tag);
			if (options.cls) el.className = options.cls;
			if (options.text) el.textContent = options.text;
			for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
			if (options.prepend) this.prepend(el);
			else this.appendChild(el);
			return el;
		},
		createDiv(this: HTMLElement, options?: { cls?: string; text?: string; attr?: Record<string, string>; prepend?: boolean }) { return this.createEl("div", options); },
		createSpan(this: HTMLElement, options?: { cls?: string; text?: string; attr?: Record<string, string>; prepend?: boolean }) { return this.createEl("span", options); },
		setCssProps(this: HTMLElement, props: Record<string, string>) {
			for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
		},
	});
}

test("只读卡片及其正文占位保留可见预览并移除折叠操作、ID 和任务句柄", () => {
	const dom = new JSDOM('<article id="old-card"><div class="knomo-card-content" id="knomo-fold-content-1" data-knomo-fold-id>'
		+ '<p><input data-knomo-memo-id="old" data-knomo-task-index="2" data-knomo-source-revision="old" type="checkbox"> Task</p>'
		+ '<p data-knomo-fold-excerpt>Preview</p><p data-knomo-fold-hidden>Memo continues</p></div>'
		+ '<button data-knomo-fold-control aria-controls="knomo-fold-content-1">Read</button></article>');
	installObsidianDomHelpers(dom);
	const doc = dom.window.document, old = doc.querySelector("article")!;
	Object.assign(old.querySelector(".knomo-card-content")!, { getBoundingClientRect: () => ({ top: 12, bottom: 162 }) });
	Object.assign(old.querySelector("[data-knomo-fold-control]")!, { getBoundingClientRect: () => ({ bottom: 196 }) });
	const memo = { id: "old", contentSnapshot: "Memo continues", dailyRef: { path: "Daily.md" } } as MemoViewItem;
	const readonly = makeReadonlyMemoCard(old);
	const seed = createMemoRenderPlaceholders([{ memo, card: readonly }]);
	const fresh = doc.createElement("article");
	fresh.innerHTML = '<div class="knomo-card-content"></div>';
	seed(memo, fresh);
	for (const snapshot of [fresh, readonly]) {
		assert.equal(snapshot.textContent, " TaskPreview");
		assert.equal(snapshot.querySelector("[data-knomo-fold-hidden], [data-knomo-fold-continuation], [data-knomo-fold-control], [id], [data-knomo-memo-id], [data-knomo-task-index], [data-knomo-source-revision]"), null);
		assert.equal(snapshot.querySelector("input")!.disabled, true);
		const staticPreview = snapshot.querySelector<HTMLElement>(".knomo-fold-static");
		assert.ok(staticPreview);
		assert.equal(staticPreview.style.getPropertyValue("--knomo-fold-static-height"), "184px");
	}
	assert.equal(readonly.id, "");
	assert.equal(readonly.hasAttribute("inert"), true);
	assert.equal(fresh.querySelector("[data-knomo-render-placeholder]")?.hasAttribute("inert"), true);
	assert.ok(old.querySelector("[data-knomo-fold-control]"));
	const css = readFileSync("styles.css", "utf8");
	assert.match(css, /\.knomo-plugin \.knomo-fold-static \{[^}]*box-sizing:\s*border-box;[^}]*min-height:\s*var\(--knomo-fold-static-height,\s*auto\);/u);
	dom.window.close();
});

test("preview budget and net savings tolerate half a pixel", () => {
	assert.ok(readFileSync("styles.css", "utf8").includes(`max-height: ${PREVIEW_LINES}lh;`));
	assert.equal(fitsPreview(26, 182, 156, 156.5, true), true);
	assert.equal(fitsPreview(26, 182, 156, 156.51, false), false);
	assert.equal(fitsPreview(26, 300, 156, 156.51, true), false);
	assert.equal(fitsPreview(26, 300, 156, 186, false), true);
});

test("inline handoffs freeze the visible body before reset and strip bindings", () => {
	const dom = new JSDOM('<article><div class="knomo-card-content" id="body"><p data-knomo-fold-excerpt>Visible<button data-knomo-fold-control>Read</button></p><p data-knomo-fold-hidden>Hidden</p></div></article>');
	installObsidianDomHelpers(dom);
	const card = dom.window.document.querySelector("article")!;
	const memo = { id: "one", contentSnapshot: "Visible Hidden", dailyRef: { path: "Daily.md" } } as MemoViewItem;
	const seed = createMemoRenderPlaceholders([{ memo, card }]);
	const frozen = makeReadonlyMemoCard(card);
	card.firstElementChild!.textContent = "reset";
	const target = card.cloneNode(true) as HTMLElement;
	target.firstElementChild!.replaceChildren();
	target.firstElementChild!.removeAttribute("id");
	seed(memo, target);
	for (const copy of [target, frozen]) {
		assert.equal(copy.textContent, "Visible");
		assert.equal(copy.querySelector("[id], button, [data-knomo-fold-excerpt], [data-knomo-fold-hidden]"), null);
	}
	dom.window.close();
});

test("duplicate bodies retain only their own static preview and height across a refresh", () => {
	const dom = new JSDOM("<body></body>");
	const card = (text: string, height = 0) => {
		const el = dom.window.document.createElement("article");
		el.innerHTML = `<div class="knomo-card-content" style="min-height:${height}px">${text}</div>`;
		return el;
	};
	const memo = (id: string) => ({ id, contentSnapshot: "same", dailyRef: { path: "Daily.md" } } as MemoViewItem);
	const seed = createMemoRenderPlaceholders([
		{ memo: memo("a"), card: card("full", 1500) },
		{ memo: memo("b"), card: card("excerpt", 190) },
	], new Map([["b", memo("new-b")]]));
	for (const [id, expected, height] of [["a", "full", "1500px"], ["new-b", "excerpt", "190px"], ["unknown", "", undefined]] as const) {
		const target = card("");
		seed(memo(id), target);
		assert.equal(target.textContent, expected);
		assert.equal(target.querySelector<HTMLElement>("[data-knomo-render-placeholder]")?.style.minHeight, height);
	}
	dom.window.close();
});

test("revision 更新时复用静态显示，不转移旧句柄且同文卡片独立", () => {
	const dom = new JSDOM("<body></body>");
	const card = () => { const el = dom.window.document.createElement("div"); el.innerHTML = '<div class="knomo-card-content"></div>'; return el; };
	const old = card();
	old.firstElementChild!.innerHTML = '<ul><li><input type="checkbox" data-knomo-memo-id="old">same</li></ul>';
	const memo = { id: "old", contentSnapshot: "- [ ] same", dailyRef: { path: "Daily.md" } } as MemoViewItem;
	const seed = createMemoRenderPlaceholders([{ memo, card: old }]);
	const first = card(), second = card();
	first.firstElementChild!.innerHTML = '<div data-knomo-render-placeholder class="knomo-card-text-placeholder">- [ ] same</div>';
	seed({ ...memo, id: "new-1" }, first);
	seed({ ...memo, id: "new-2" }, second);
	assert.equal(first.textContent, "same");
	assert.equal(second.textContent, "same");
	assert.notEqual(first.firstElementChild!.firstElementChild, second.firstElementChild!.firstElementChild);
	assert.equal(first.querySelector("[data-knomo-memo-id]"), null);
	assert.equal(first.querySelector("input")!.disabled, true);
	assert.ok(first.querySelector("[inert]"));
	assert.equal(old.querySelector("input")!.disabled, false);
	for (const different of [{ ...memo, contentSnapshot: "changed" }, { ...memo, dailyRef: { ...memo.dailyRef, path: "Other.md" } }]) {
		const target = card(); seed(different, target); assert.equal(target.textContent, "");
	}
	const ready = card(); ready.firstElementChild!.textContent = "fresh";
	seed(memo, ready); assert.equal(ready.textContent, "fresh");
	dom.window.close();
});

test("重建期间保留已渲染来源的格式，不复用旧来源交互或跨正文快照", () => {
	const dom = new JSDOM("<body></body>");
	const document = dom.window.document;
	const card = () => {
		const el = document.createElement("article");
		el.innerHTML = '<div class="knomo-card-content"></div><div class="knomo-source-reference-content"></div>';
		return el;
	};
	const memo = { id: "old", contentSnapshot: "same [[Old#^block|**自定义来源**]]", dailyRef: { path: "Daily.md" } } as MemoViewItem;
	const old = card();
	old.querySelector(".knomo-card-content")!.textContent = "same";
	old.querySelector(".knomo-source-reference-content")!.innerHTML = '<p>引用自：<a class="internal-link" data-href="Old#^block" data-knomo-source-path="Daily.md"><strong>自定义来源</strong></a></p>';
	const seed = createMemoRenderPlaceholders([{ memo, card: old }]);
	const first = card(), second = card();
	first.querySelector(".knomo-source-reference-content")!.innerHTML = '<p data-knomo-render-placeholder>引用自：**自定义来源**</p>';
	seed({ ...memo, id: "new-1" }, first);
	seed({ ...memo, id: "new-2" }, second);
	for (const target of [first, second]) {
		assert.equal(target.querySelector(".knomo-source-reference-content")!.textContent, "引用自：自定义来源");
		assert.ok(target.querySelector(".knomo-source-reference-content strong"));
		assert.ok(target.querySelector(".knomo-source-reference-content [inert]"));
	}
	assert.notEqual(first.querySelector("strong"), second.querySelector("strong"));
	for (const different of [{ ...memo, contentSnapshot: "changed [[New#^other]]" }, { ...memo, dailyRef: { ...memo.dailyRef, path: "Other.md" } }]) {
		const changed = card(); seed(different, changed); assert.equal(changed.textContent, "");
	}
	const ready = card(); ready.querySelector(".knomo-source-reference-content")!.textContent = "当前来源";
	seed(memo, ready); assert.equal(ready.querySelector(".knomo-source-reference-content")!.textContent, "当前来源");
	dom.window.close();
});

test("同文 occurrence 的被引用占位独立，连续重建仍不可操作且不覆盖新结果", () => {
	const dom = new JSDOM("<body></body>");
	const document = dom.window.document;
	const memo = (lineNumberHint: number) => ({ id: `old-${lineNumberHint}`, contentSnapshot: "same",
		dailyRef: { path: "Daily.md", lineNumberHint } } as MemoViewItem);
	const old = (text: string) => {
		const card = document.createElement("article");
		card.innerHTML = `<section class="knomo-memo-referrers knomo-card-meta" data-preview-signature="old"><button class="knomo-referrer-preview" data-relation-target="old" data-relation-action="preview">${text}</button></section>`;
		return card;
	};
	const first = old("first ref"), second = old("second ref");
	let clicks = 0; first.querySelector("button")!.addEventListener("click", () => clicks++);
	const seed = createMemoRenderPlaceholders([{ memo: memo(1), card: first }, { memo: memo(2), card: second }]);
	for (const [line, text] of [[1, "first ref"], [2, "second ref"]] as const) {
		const target = document.createElement("article"); seed({ ...memo(line), id: "new" }, target);
		assert.equal(target.textContent, text);
		assert.ok(target.querySelector(".knomo-memo-referrers[inert][data-stale]"));
		assert.equal(target.querySelector("[data-preview-signature], [data-relation-target], [data-relation-action]"), null);
		target.querySelector("button")!.click(); assert.equal(clicks, 0);
		const next = document.createElement("article");
		createMemoRenderPlaceholders([{ memo: memo(line), card: target }])(memo(line), next);
		assert.equal(next.textContent, text);
		assert.equal(next.querySelector("button")!.disabled, true);
	}
	const ready = old("fresh"); seed(memo(1), ready); assert.equal(ready.textContent, "fresh");
	const shifted = document.createElement("article"); seed(memo(3), shifted); assert.equal(shifted.textContent, "");
	dom.window.close();
});

test("视觉裁剪卡片在只读交接与重建占位期间保留渐隐裁剪容器与独立展开标签", () => {
	const dom = new JSDOM('<article id="clip-card"><div class="knomo-card-body">'
		+ '<div class="knomo-card-content" data-knomo-fold-clipped style="--knomo-fold-clip-height: 156px">'
		+ '<pre>line 1\nline 2</pre><p data-knomo-fold-hidden>Hidden tail</p></div>'
		+ '<button data-knomo-fold-control>Read full memo</button></div></article>');
	installObsidianDomHelpers(dom);
	const doc = dom.window.document, old = doc.querySelector<HTMLElement>("article")!;
	Object.assign(old.querySelector(".knomo-card-content")!, { getBoundingClientRect: () => ({ top: 10, bottom: 166, height: 156 }) });
	Object.assign(old.querySelector("[data-knomo-fold-control]")!, { getBoundingClientRect: () => ({ bottom: 194 }) });
	const memo = { id: "clip", contentSnapshot: "```js\nline 1\n```", dailyRef: { path: "Daily.md" } } as MemoViewItem;
	const readonly = makeReadonlyMemoCard(old);
	const seed = createMemoRenderPlaceholders([{ memo, card: readonly }]);
	const fresh = doc.createElement("article");
	fresh.innerHTML = '<div class="knomo-card-body"><div class="knomo-card-content"></div></div>';
	seed(memo, fresh);
	for (const snapshot of [readonly, fresh]) {
		const staticHost = snapshot.querySelector<HTMLElement>(".knomo-fold-static");
		const clipBox = staticHost?.querySelector<HTMLElement>(":scope > .knomo-fold-static-clip");
		const label = staticHost?.querySelector<HTMLElement>(":scope > .knomo-fold-label");
		assert.ok(staticHost);
		assert.ok(clipBox);
		assert.ok(label);
		assert.equal(staticHost.style.getPropertyValue("--knomo-fold-static-height"), "184px");
		assert.equal(clipBox.style.getPropertyValue("--knomo-fold-clip-height"), "156px");
		assert.equal(label.getAttribute("data-label"), "Read full memo");
		assert.equal(clipBox.querySelector("pre")?.textContent, "line 1\nline 2");
		assert.equal(snapshot.querySelector("[data-knomo-fold-clipped], [data-knomo-fold-hidden], [data-knomo-fold-control]"), null);
	}
	dom.window.close();
});

test("anchor-based static placeholders survive line shifts and body edits while rejecting ambiguity", () => {
	const dom = new JSDOM("<body></body>");
	installObsidianDomHelpers(dom);
	const doc = dom.window.document;
	const makeMemo = (id: string, content: string, line: number, blockId: string | null, rawBlockHash = `hash-${id}`) => ({
		id,
		contentSnapshot: content,
		dailyRef: { path: "Daily.md", lineNumberHint: line },
		catalog: {
			observationHandle: { sourcePath: "Daily.md", sourceRevision: id, startLine: line, endLine: line, rawBlockHash },
			observation: { existingBlockId: blockId },
		},
	} as unknown as MemoViewItem);
	const makeOldCard = (refText: string, starred = true) => {
		const card = doc.createElement("article");
		card.innerHTML = (starred ? '<span class="knomo-card-status-icons"><span class="knomo-card-favorite" role="img" aria-label="Starred"><svg></svg></span></span>' : "")
			+ `<section class="knomo-memo-referrers knomo-card-meta" data-preview-signature="old" data-visual-signature="v1"><button class="knomo-referrer-preview" data-relation-target="old" data-relation-action="preview">${refText}</button></section>`;
		return card;
	};

	// 上方插入行导致行号偏移，或本卡正文编辑但保留唯一 ^blockId 时，均承接静态只读占位。
	const oldMemo = makeMemo("old", "original", 1, "a1");
	const shiftedMemo = makeMemo("shifted", "original", 4, "a1");
	const editedMemo = makeMemo("edited", "updated body", 4, "a1", "hash-edited");
	const removedAnchorMemo = makeMemo("no-anchor", "updated body", 4, null, "hash-none");
	for (const nextMemo of [shiftedMemo, editedMemo]) {
		const seed = createMemoRenderPlaceholders([{ memo: oldMemo, card: makeOldCard("ref A") }], undefined, true, [nextMemo]);
		const checkingCard = doc.createElement("article");
		checkingCard.setAttribute("data-knomo-favorite-checking", "");
		seed(nextMemo, checkingCard);
		assert.equal(checkingCard.querySelector(".knomo-referrer-preview")?.textContent, "ref A");
		assert.ok(checkingCard.querySelector(".knomo-memo-referrers[data-knomo-render-placeholder][inert][data-stale]"));
		assert.equal(checkingCard.querySelector<HTMLButtonElement>(".knomo-referrer-preview")!.disabled, true);
		assert.equal(checkingCard.querySelector("[data-relation-target], [data-relation-action]"), null);
		assert.ok(checkingCard.querySelector(":scope > .knomo-card-status-icons > .knomo-card-favorite[data-knomo-render-placeholder][inert]"));

		// 非 checking 态不承接旧星标。
		const settledCard = doc.createElement("article");
		seed(nextMemo, settledCard);
		assert.equal(settledCard.querySelector(".knomo-card-favorite"), null);
	}

	// 删除 ^blockId 后不误挂旧被引用或旧星标。
	const seedRemoved = createMemoRenderPlaceholders([{ memo: oldMemo, card: makeOldCard("ref A") }], undefined, true, [removedAnchorMemo]);
	const targetRemoved = doc.createElement("article");
	targetRemoved.setAttribute("data-knomo-favorite-checking", "");
	seedRemoved(removedAnchorMemo, targetRemoved);
	assert.equal(targetRemoved.querySelector(".knomo-memo-referrers"), null);
	assert.equal(targetRemoved.querySelector(".knomo-card-favorite"), null);

	// 源侧或目标侧出现重复 ^blockId 歧义时 fail-closed，拒绝按锚点降级承接。
	const dupA = makeMemo("dup-a", "updated", 2, "dup", "h1");
	const dupB = makeMemo("dup-b", "updated 2", 5, "dup", "h2");
	const seedTargetDup = createMemoRenderPlaceholders([{ memo: makeMemo("old-dup", "before", 1, "dup", "h0"), card: makeOldCard("ref dup") }], undefined, true, [dupA, dupB]);
	const targetDupCard = doc.createElement("article");
	targetDupCard.setAttribute("data-knomo-favorite-checking", "");
	seedTargetDup(dupA, targetDupCard);
	assert.equal(targetDupCard.querySelector(".knomo-memo-referrers"), null);
	assert.equal(targetDupCard.querySelector(".knomo-card-favorite"), null);

	const seedSourceDup = createMemoRenderPlaceholders([
		{ memo: makeMemo("s1", "before 1", 1, "dup", "hs1"), card: makeOldCard("ref 1") },
		{ memo: makeMemo("s2", "before 2", 2, "dup", "hs2"), card: makeOldCard("ref 2") },
	], undefined, true, [dupA]);
	const sourceDupCard = doc.createElement("article");
	sourceDupCard.setAttribute("data-knomo-favorite-checking", "");
	seedSourceDup(dupA, sourceDupCard);
	assert.equal(sourceDupCard.querySelector(".knomo-memo-referrers"), null);
	assert.equal(sourceDupCard.querySelector(".knomo-card-favorite"), null);
	dom.window.close();
});

test("internal link helper ignores links inside inert, readonly transition, and render placeholder subtrees", async () => {
	const { getMarkdownInternalLinkInfo } = await import("../src/ui/MarkdownInternalLink");
	const dom = new JSDOM("<body></body>");
	const doc = dom.window.document;
	// 最小 DOM 原型补丁，兼容 Obsidian Element.instanceOf / getAttr。
	Object.assign(dom.window.Element.prototype, {
		instanceOf(this: Element, ctor: new (...args: unknown[]) => unknown) { return this instanceof ctor; },
		getAttr(this: Element, name: string) { return this.getAttribute(name); },
	});
	const originalElement = globalThis.Element;
	const originalAnchor = globalThis.HTMLAnchorElement;
	Object.assign(globalThis, { Element: dom.window.Element, HTMLAnchorElement: dom.window.HTMLAnchorElement });
	try {
		const live = doc.createElement("div");
		live.innerHTML = '<a class="internal-link" data-href="Note" data-knomo-source-path="Daily.md">Note</a>';
		assert.equal(getMarkdownInternalLinkInfo(live.querySelector("a"))?.linktext, "Note");
		for (const attr of ["inert", "data-knomo-readonly-transition", "data-knomo-render-placeholder"]) {
			const blocked = doc.createElement("div");
			blocked.setAttribute(attr, "");
			blocked.innerHTML = '<a class="internal-link" data-href="Note" data-knomo-source-path="Daily.md">Note</a>';
			assert.equal(getMarkdownInternalLinkInfo(blocked.querySelector("a")), null, attr);
		}
	} finally {
		Object.assign(globalThis, { Element: originalElement, HTMLAnchorElement: originalAnchor });
		dom.window.close();
	}
});
