import type { Menu, WorkspaceLeaf } from "obsidian";

export interface MarkdownInternalLinkInfo {
	element: HTMLAnchorElement;
	linktext: string;
	sourcePath: string;
}

export interface MarkdownInternalLinkContextMenuHost {
	isDesktop: boolean;
	createMenu: () => Pick<Menu, "showAtMouseEvent">;
	handleLinkContextMenu?: (
		menu: Menu,
		linktext: string,
		sourcePath: string,
		leaf?: WorkspaceLeaf,
	) => boolean;
	beforeShowMenu?: () => void;
	leaf?: WorkspaceLeaf;
}

const DISABLED_LINK_CONTAINER_SELECTOR = "[inert], [aria-disabled=\"true\"], [data-knomo-readonly-transition], [data-knomo-render-placeholder]";

export function getMarkdownInternalLinkInfo(target: EventTarget | null): MarkdownInternalLinkInfo | null {
	const targetNode = target as Node | null;
	if (targetNode === null || !targetNode.instanceOf(Element)) {
		return null;
	}
	const linkEl = targetNode.closest("a.internal-link");
	if (!linkEl?.instanceOf(HTMLAnchorElement)
		|| linkEl.closest(DISABLED_LINK_CONTAINER_SELECTOR) !== null) {
		return null;
	}
	const linktext = linkEl.getAttribute("data-href") ?? linkEl.getAttribute("href");
	const sourcePath = linkEl.getAttr("data-knomo-source-path");
	if (!linktext || sourcePath === null) {
		return null;
	}
	return {
		element: linkEl,
		linktext,
		sourcePath,
	};
}

export function handleMarkdownInternalLinkContextMenu(
	event: MouseEvent,
	host: MarkdownInternalLinkContextMenuHost,
): boolean {
	if (!host.isDesktop || typeof host.handleLinkContextMenu !== "function") {
		return false;
	}
	const linkInfo = getMarkdownInternalLinkInfo(event.target);
	if (linkInfo === null) {
		return false;
	}
	const menu = host.createMenu();
	let handled = false;
	try {
		handled = host.handleLinkContextMenu(menu as Menu, linkInfo.linktext, linkInfo.sourcePath, host.leaf) === true;
	} catch {
		return false;
	}
	if (!handled) {
		return false;
	}
	host.beforeShowMenu?.();
	event.preventDefault();
	menu.showAtMouseEvent(event);
	return true;
}
