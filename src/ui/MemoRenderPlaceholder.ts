import type { MemoViewItem } from "../types/memoView";
import { retainReadonlyCardImages } from "./KnomoCardImages";
import { getMemoRenderKey } from "./MemoRenderRevision";
import { clearMemoFoldSnapshot, foldFootprint, FOLD_CLIPPED, FOLD_CONTROL, FOLD_EXCERPT, FOLD_HIDDEN } from "./MemoCardFoldPreview";

export function makeReadonlyMemoCard(card: HTMLElement): HTMLElement {
	const snapshot = card.cloneNode(true) as HTMLElement;
	preserveReadonlyMemoPreview(card, snapshot.querySelector(".knomo-card-content"));
	clearMemoFoldSnapshot(snapshot);
	snapshot.setAttribute("data-knomo-readonly-transition", "");
	snapshot.setAttribute("inert", "");
	for (const element of [snapshot, ...Array.from(snapshot.querySelectorAll<HTMLElement>("*"))]) {
		for (const attribute of Array.from(element.attributes)) {
			if (attribute.name === "id" || attribute.name === "aria-controls" || attribute.name === "data-action"
				|| attribute.name === "data-memo-action" || attribute.name === "data-memo-id" || attribute.name === "href"
				|| attribute.name === "data-href" || attribute.name === "tabindex" || attribute.name === "contenteditable"
				|| attribute.name.startsWith("data-knomo-") && attribute.name !== "data-knomo-readonly-transition"
				|| attribute.name.startsWith("data-relation-")) element.removeAttribute(attribute.name);
		}
	}
	for (const input of Array.from(snapshot.querySelectorAll<HTMLInputElement>("input, button, select, textarea"))) input.disabled = true;
	retainReadonlyCardImages(card, snapshot);
	card.replaceWith(snapshot);
	return snapshot;
}

function preserveReadonlyMemoPreview(card: HTMLElement, content: HTMLElement | null): void {
	const original = card.querySelector<HTMLElement>(".knomo-card-content");
	const control = card.querySelector(`[${FOLD_CONTROL}]`);
	if (!original || !control?.hasAttribute(FOLD_CONTROL) || !content) return;

	// 保留原正文和按钮合计占用的空间，匹配正文的静态占位也可沿用这个高度。
	const height = foldFootprint(original.getBoundingClientRect(), control.getBoundingClientRect());
	content.classList.add("knomo-fold-static");
	// 交接期间只画原按钮的文字，既不保留操作入口，也不把标签混入正文。
	const labelOptions = {
		cls: "knomo-fold-label",
		attr: { "aria-hidden": "true", "data-label": control.textContent ?? "" },
	};
	content.querySelectorAll(`[${FOLD_HIDDEN}]`).forEach(element => element.remove());
	if (original.hasAttribute(FOLD_CLIPPED)) {
		const children = Array.from(content.childNodes);
		content.replaceChildren();
		const clipBox = content.createDiv({ cls: "knomo-fold-static-clip" });
		const clipHeight = original.style.getPropertyValue("--knomo-fold-clip-height")
			|| (original.getBoundingClientRect().height > 0 ? `${original.getBoundingClientRect().height}px` : "");
		if (clipHeight) clipBox.setCssProps({ "--knomo-fold-clip-height": clipHeight });
		clipBox.append(...children);
		content.createSpan(labelOptions);
		content.removeAttribute(FOLD_CLIPPED);
		content.style.removeProperty("--knomo-fold-clip-height");
	} else {
		const inline = content.querySelector(`[${FOLD_CONTROL}]`);
		const label = content.createSpan(labelOptions);
		if (inline) inline.replaceWith(label);
	}
	if (height > 0) {
		content.setCssProps({ "--knomo-fold-static-height": `${height}px` });
	}
	content.querySelectorAll(`[${FOLD_EXCERPT}]`).forEach(element => {
		element.classList.add("knomo-card-fold-excerpt");
		element.removeAttribute(FOLD_EXCERPT);
	});
}

// 只保存本次重绘期间的静态显示，不复用旧 occurrence 句柄或交互监听。
export function createMemoRenderPlaceholders(entries: readonly { memo: MemoViewItem; card: HTMLElement }[],
	changes?: ReadonlyMap<string, MemoViewItem | null>, preserveFold = true, targetMemos?: readonly MemoViewItem[]) {
	const selectors = [".knomo-card-content", ".knomo-source-reference-content"] as const;
	type Sections = (HTMLElement | null)[];
	const byRenderKey = new Map<string, { body: string; sections: Sections }>();
	const snapshots = new Map<string, Sections | null>();
	const key = (memo: MemoViewItem) => JSON.stringify([memo.dailyRef.path, memo.contentSnapshot]);
	const referrers = new Map<string, HTMLElement>();
	const referrersByAnchor = new Map<string, HTMLElement>();
	const favoriteBadges = new Map<string, HTMLElement>();
	const favoriteBadgesByAnchor = new Map<string, HTMLElement>();
	// 行位置与文件内锚点只用于本次重绘的静态占位，不授予 occurrence 身份或操作权限。
	const referrerKey = (memo: MemoViewItem) => JSON.stringify([key(memo), memo.dailyRef.lineNumberHint,
		memo.catalog?.observationHandle.rawBlockHash]);
	const anchorKey = (memo: MemoViewItem): string | null => {
		const blockId = memo.catalog?.observation?.existingBlockId;
		return blockId ? JSON.stringify([memo.dailyRef.path, blockId]) : null;
	};
	const sourceAnchorCounts = new Map<string, number>();
	for (const { memo } of entries) {
		const anchor = anchorKey(changes?.get(memo.id) ?? memo);
		if (anchor) sourceAnchorCounts.set(anchor, (sourceAnchorCounts.get(anchor) ?? 0) + 1);
	}
	const targetAnchorCounts = new Map<string, number>();
	if (targetMemos) for (const memo of targetMemos) {
		const anchor = anchorKey(memo);
		if (anchor) targetAnchorCounts.set(anchor, (targetAnchorCounts.get(anchor) ?? 0) + 1);
	}
	const getUniqueAnchor = (map: ReadonlyMap<string, HTMLElement>, memo: MemoViewItem): HTMLElement | undefined => {
		const anchor = anchorKey(memo);
		if (!anchor || (targetMemos && (targetAnchorCounts.get(anchor) ?? 0) !== 1)) return undefined;
		return map.get(anchor);
	};
	for (const { memo, card } of entries) {
		const sections = selectors.map(selector => {
			const section = card.querySelector<HTMLElement>(selector);
			if (section && selector === ".knomo-card-content") {
				if (!preserveFold && (section.matches(".knomo-fold-static") || section.querySelector(".knomo-fold-static"))) return null;
				if (preserveFold && card.querySelector(`[${FOLD_CONTROL}]`)) {
					const copy = section.cloneNode(true) as HTMLElement;
					preserveReadonlyMemoPreview(card, copy);
					return copy;
				}
			}
			return section && section.childNodes.length > 0 ? section : null;
		});
		const body = key(memo);
		const current = changes?.has(memo.id) ? changes.get(memo.id) : memo;
		if (current && key(current) === body) byRenderKey.set(getMemoRenderKey(current), { body, sections });
		// 同文的只读预览可能各有不同的高度，存在歧义时保留新卡自己的占位。
		snapshots.set(body, snapshots.has(body) ? null : sections);
		const target = changes?.get(memo.id) ?? memo;
		const exactKey = referrerKey(target);
		const anchor = anchorKey(target);
		const uniqueSourceAnchor = anchor !== null && sourceAnchorCounts.get(anchor) === 1;
		const region = card.querySelector<HTMLElement>(".knomo-memo-referrers");
		if (region) {
			referrers.set(exactKey, region);
			if (uniqueSourceAnchor) referrersByAnchor.set(anchor, region);
		}
		const favorite = card.querySelector<HTMLElement>(":scope > .knomo-card-status-icons > .knomo-card-favorite");
		if (favorite) {
			favoriteBadges.set(exactKey, favorite);
			if (uniqueSourceAnchor) favoriteBadgesByAnchor.set(anchor, favorite);
		}
	}
	return (memo: MemoViewItem, card: HTMLElement): void => {
		const exact = byRenderKey.get(getMemoRenderKey(memo));
		const body = key(memo);
		const previousSections = exact?.body === body ? exact.sections : snapshots.get(body);
		const exactKey = referrerKey(memo);
		const previousReferrers = referrers.get(exactKey) ?? getUniqueAnchor(referrersByAnchor, memo);
		if (previousReferrers && !card.querySelector(".knomo-memo-referrers") && !card.closest(".knomo-relations-page")) {
			const snapshot = previousReferrers.cloneNode(true) as HTMLElement;
			snapshot.setAttribute("data-knomo-render-placeholder", "");
			snapshot.setAttribute("inert", "");
			snapshot.dataset.stale = "true";
			snapshot.removeAttribute("data-preview-signature");
			// 克隆不携带监听器，且不能以旧目标响应键盘、指针或委托事件。
			for (const element of Array.from(snapshot.querySelectorAll<HTMLElement>("*"))) {
				for (const attribute of ["data-relation-target", "data-relation-action", "data-memo-id", "data-knomo-memo-id", "data-action"]) element.removeAttribute(attribute);
			}
			for (const button of Array.from(snapshot.querySelectorAll("button"))) button.disabled = true;
			card.appendChild(snapshot);
		}
		const previousFavorite = card.hasAttribute("data-knomo-favorite-checking")
			? favoriteBadges.get(exactKey) ?? getUniqueAnchor(favoriteBadgesByAnchor, memo) : undefined;
		if (previousFavorite && !card.querySelector(":scope > .knomo-card-status-icons > .knomo-card-favorite")) {
			const existingIcons = card.querySelector<HTMLElement>(":scope > .knomo-card-status-icons");
			const icons = existingIcons ?? (typeof card.createSpan === "function"
				? card.createSpan({ cls: "knomo-card-status-icons" })
				: card.appendChild(Object.assign(card.ownerDocument.createElement("span"), { className: "knomo-card-status-icons" })));
			const snapshot = previousFavorite.cloneNode(true) as HTMLElement;
			snapshot.setAttribute("data-knomo-render-placeholder", "");
			snapshot.setAttribute("inert", "");
			icons.prepend(snapshot);
		}
		if (!previousSections) return;
		for (const [index, selector] of selectors.entries()) {
			const previous = previousSections[index];
			const content = card.querySelector<HTMLElement>(selector);
			if (!previous || !content || (content.childNodes.length > 0 && !content.querySelector(":scope > [data-knomo-render-placeholder]"))) continue;
			const snapshot = (previous.querySelector(":scope > [data-knomo-render-placeholder]") ?? previous).cloneNode(true) as HTMLElement;
			clearMemoFoldSnapshot(snapshot);
			snapshot.className = snapshot.classList.contains("knomo-card-text-placeholder") ? "knomo-card-text-placeholder"
				: snapshot.classList.contains("knomo-fold-static") ? "knomo-fold-static" : "";
			snapshot.removeAttribute("id");
			snapshot.querySelectorAll("[id], [aria-controls]").forEach(element => {
				element.removeAttribute("id");
				element.removeAttribute("aria-controls");
			});
			snapshot.setAttribute("data-knomo-render-placeholder", "");
			snapshot.setAttribute("inert", "");
			// 新 Markdown 完成渲染前，正文和来源快照只供显示；同文卡片也各自使用独立克隆。
			snapshot.querySelectorAll("[data-knomo-memo-id], [data-knomo-task-index], [data-knomo-source-revision], [data-knomo-source-path], [data-action]").forEach(element => {
				for (const attr of ["data-knomo-memo-id", "data-knomo-task-index", "data-knomo-source-revision", "data-knomo-source-path", "data-action"]) element.removeAttribute(attr);
			});
			snapshot.querySelectorAll<HTMLInputElement>("input").forEach(input => { input.disabled = true; });
			content.replaceChildren(snapshot);
		}
	};
}
