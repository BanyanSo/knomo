import { setIcon } from "obsidian";

import { t } from "../i18n";
import { KNOMO_LOGO_ICON } from "../icons";
import { buildTagTree } from "../utils/tagTree";
import type { TagSummary, TagTreeNode } from "../utils/tagTree";
import { getSidebarNavItems, TRASH_NAV_ITEM } from "./viewNavigation";
import type { SidebarNav, SidebarNavItem } from "./viewNavigation";

export const SIDEBAR_MIN_WIDTH = 210;
export const SIDEBAR_MAX_WIDTH = 300;

interface KnomoSidebarOptions {
	sidebarMinWidth: number;
	sidebarMaxWidth: number;
	timeBuoyEnabled?: boolean;
	createHiddenText: (container: HTMLElement, id: string, text: string) => string;
	createIconButton: (
		container: HTMLElement,
		icon: string,
		ariaLabel: string,
		cls: string,
		action: string,
		showTooltip?: boolean,
	) => HTMLButtonElement;
}

export interface KnomoSidebarBodyElements {
	statsEl: HTMLElement;
	allTagsEl: HTMLElement;
	trashCountEl: HTMLElement;
}

export interface KnomoSidebarElements extends KnomoSidebarBodyElements {
	resizerEl: HTMLElement;
}

export interface KnomoSidebarBodyOptions {
	timeBuoyEnabled?: boolean;
	createHiddenText: (container: HTMLElement, id: string, text: string) => string;
}

export interface RenderSidebarTagsOptions {
	activeTagKey: string | null;
	expandedTagGroups: ReadonlySet<string>;
	emptyText: string;
}

export interface SidebarDragState {
	pointerId: number;
	startX: number;
	startWidth: number;
}

export function renderKnomoSidebarBrand(container: HTMLElement): HTMLElement {
	const brand = container.createDiv({ cls: "knomo-brand" });
	const title = brand.createDiv({ cls: "knomo-brand-title" });
	setIcon(title.createSpan({ cls: "knomo-brand-logo", attr: { "aria-hidden": "true" } }), KNOMO_LOGO_ICON);
	title.createSpan({ text: "Knomo" });
	brand.createDiv({ cls: "knomo-brand-subtitle", text: t("sidebar.subtitle") });
	return brand;
}

export function renderKnomoSidebarBody(sidebar: HTMLElement, options: KnomoSidebarBodyOptions): KnomoSidebarBodyElements {
	const statsLabelId = options.createHiddenText(sidebar, "stats-label", t("sidebar.stats"));
	const statsEl = sidebar.createDiv({ cls: "knomo-sidebar-stats", attr: { "aria-labelledby": statsLabelId, tabindex: "-1" } });

	const navLabelId = options.createHiddenText(sidebar, "nav-label", t("sidebar.scope"));
	const nav = sidebar.createEl("nav", {
		cls: "knomo-nav",
		attr: { "aria-labelledby": navLabelId },
	});
	for (const item of getSidebarNavItems(options.timeBuoyEnabled === true)) {
		renderSidebarNavButton(nav, item);
	}

	const allTagSection = sidebar.createDiv({ cls: "knomo-tag-section" });
	allTagSection.createDiv({ cls: "knomo-section-label", text: t("sidebar.allTags") });
	const allTagsEl = allTagSection.createDiv({ cls: "knomo-tag-list" });

	const trashSection = sidebar.createDiv({ cls: "knomo-trash-section" });
	const trashButton = renderSidebarNavButton(trashSection, TRASH_NAV_ITEM);
	trashButton.addClass("knomo-trash-nav-button");
	const trashCountEl = trashButton.createSpan({ cls: "knomo-trash-count" });

	const settingsButton = trashSection.createEl("button", {
		cls: "knomo-nav-button knomo-settings-nav-button",
		attr: {
			type: "button",
			"data-action": "open-settings",
		},
	});
	setIcon(settingsButton.createSpan({ cls: "knomo-button-icon" }), "settings");
	settingsButton.createSpan({ cls: "knomo-button-label", text: t("nav.settings") });

	return {
		statsEl,
		allTagsEl,
		trashCountEl,
	};
}

export function renderKnomoSidebar(sidebar: HTMLElement, options: KnomoSidebarOptions): KnomoSidebarElements {
	const header = sidebar.createDiv({ cls: "knomo-sidebar-header" });
	renderKnomoSidebarBrand(header);
	const actions = header.createDiv({ cls: "knomo-sidebar-actions" });
	options.createIconButton(actions, "refresh-cw", t("sidebar.refresh"), "knomo-sidebar-action", "refresh");
	options.createIconButton(actions, "panel-left-close", t("sidebar.hide"), "knomo-sidebar-action knomo-desktop-only", "collapse-sidebar");

	options.createIconButton(actions, "x", t("sidebar.hide"), "knomo-sidebar-action knomo-drawer-close", "close-drawer");

	const body = renderKnomoSidebarBody(sidebar, {
		timeBuoyEnabled: options.timeBuoyEnabled,
		createHiddenText: options.createHiddenText,
	});

	const resizerLabelId = options.createHiddenText(sidebar, "resizer-label", t("sidebar.resize"));
	const resizerEl = sidebar.createDiv({
		cls: "knomo-sidebar-resizer knomo-desktop-only",
		attr: {
			role: "separator",
			"aria-orientation": "vertical",
			"aria-labelledby": resizerLabelId,
			"aria-valuemin": String(options.sidebarMinWidth),
			"aria-valuemax": String(options.sidebarMaxWidth),
			tabindex: "0",
		},
	});

	return {
		...body,
		resizerEl,
	};
}

export function clampSidebarWidth(width: number): number {
	return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

export function getSidebarDragWidth(drag: SidebarDragState, clientX: number): number {
	return drag.startWidth + clientX - drag.startX;
}

export function renderSidebarStat(container: HTMLElement, value: string, label: string): { value: HTMLElement; label: HTMLElement } {
	const item = container.createDiv({ cls: "knomo-stat" });
	return {
		value: item.createDiv({ cls: "knomo-stat-value", text: value }),
		label: item.createDiv({ cls: "knomo-stat-label", text: label }),
	};
}

const sidebarStats = new WeakMap<HTMLElement, Array<{ value: HTMLElement; label: HTMLElement }>>();

export function renderSidebarStats(container: HTMLElement, metrics: readonly [string, string][]): void {
	const items = sidebarStats.get(container);
	if (!items || items.length !== metrics.length || !items.every(item => container.contains(item.value) && container.contains(item.label))) {
		container.empty();
		sidebarStats.set(container, metrics.map(([value, label]) => renderSidebarStat(container, value, label)));
		return;
	}
	metrics.forEach(([value, label], index) => {
		const item = items[index];
		if (item.value.getText() !== value) item.value.setText(value);
		if (item.label.getText() !== label) item.label.setText(label);
	});
}

export function renderSidebarTags(container: HTMLElement | null, tags: TagSummary[], options: RenderSidebarTagsOptions): void {
	if (container === null) {
		return;
	}
	container.empty();
	const tree = buildTagTree(tags);
	if (tree.length === 0) {
		container.createDiv({ cls: "knomo-muted-text", text: options.emptyText });
		return;
	}
	for (const tag of tree) {
		renderTagTreeNode(container, tag, options);
	}
}

export function syncSidebarTagGroupExpanded(node: HTMLElement, toggle: HTMLElement, expanded: boolean): void {
	node.toggleClass("is-collapsed", !expanded);
	toggle.setAttr("aria-expanded", expanded ? "true" : "false");
	toggle.setAttr("aria-label", expanded ? t("tags.collapseGroup") : t("tags.expandGroup"));
}

export function syncSidebarNavButtons(rootEl: HTMLElement | null, activeNav: SidebarNav | null): void {
	rootEl?.findAll("[data-nav]").forEach((element) => {
		const active = activeNav !== null && element.getAttr("data-nav") === activeNav;
		element.toggleClass("is-active", active);
		element.setAttr("aria-pressed", active ? "true" : "false");
	});
}

function renderSidebarNavButton(container: HTMLElement, item: SidebarNavItem): HTMLButtonElement {
	const button = container.createEl("button", {
		cls: "knomo-nav-button",
		attr: {
			type: "button",
			"aria-pressed": "false",
			"data-nav": item.nav,
		},
	});
	setIcon(button.createSpan({ cls: "knomo-button-icon" }), item.icon);
	button.createSpan({ cls: "knomo-button-label", text: item.label });
	return button;
}

function renderTagTreeNode(container: HTMLElement, tag: TagTreeNode, options: RenderSidebarTagsOptions): void {
	const collapsed = tag.children.length > 0 && !options.expandedTagGroups.has(tag.key);
	const node = container.createDiv({ cls: collapsed ? "knomo-tag-node is-collapsed" : "knomo-tag-node" });
	const row = node.createDiv({ cls: "knomo-tag-row" });
	const button = row.createEl("button", {
		cls: options.activeTagKey === tag.key ? "knomo-tag-nav is-active" : "knomo-tag-nav",
		attr: {
			type: "button",
			"data-tag": tag.name,
			"data-tag-key": tag.key,
			"aria-pressed": options.activeTagKey === tag.key ? "true" : "false",
		},
	});
	button.createSpan({ cls: "knomo-tag-name", text: tag.label });
	if (tag.children.length > 0) {
		const toggle = row.createEl("button", {
			cls: "knomo-tag-toggle",
			attr: {
				type: "button",
				"aria-label": collapsed ? t("tags.expandGroup") : t("tags.collapseGroup"),
				"aria-expanded": collapsed ? "false" : "true",
				"data-tag-toggle": tag.key,
			},
		});
		toggle.createSpan({ cls: "knomo-tag-count", text: String(tag.count) });
		const toggleIcon = toggle.createSpan({ cls: "knomo-tag-toggle-icon" });
		setIcon(toggleIcon, "chevron-down");
	} else {
		row.createSpan({ cls: "knomo-tag-count", text: String(tag.count) });
	}
	if (tag.children.length > 0) {
		const children = node.createDiv({ cls: "knomo-tag-children" });
		for (const child of tag.children) {
			renderTagTreeNode(children, child, options);
		}
	}
}
