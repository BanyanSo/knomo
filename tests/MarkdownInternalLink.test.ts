import test from "node:test";
import assert from "node:assert/strict";

import { getMarkdownInternalLinkInfo, handleMarkdownInternalLinkContextMenu } from "../src/ui/MarkdownInternalLink";

test("markdown internal link info prefers data-href over href", () => {
	withDomGlobals(() => {
		const link = new TestElement("a", {
			cls: "internal-link",
			attr: {
				href: "Fallback",
				"data-href": "Project",
				"data-knomo-source-path": "Daily/2026-06-02.md",
			},
		});

		assert.deepEqual(toPlainInfo(getMarkdownInternalLinkInfo(link.asEventTarget())), {
			element: link,
			linktext: "Project",
			sourcePath: "Daily/2026-06-02.md",
		});
	});
});

test("markdown internal link info resolves nested link targets", () => {
	withDomGlobals(() => {
		const link = new TestElement("a", {
			cls: "internal-link",
			attr: {
				href: "Project",
				"data-knomo-source-path": "Daily/2026-06-02.md",
			},
		});
		const child = link.createSpan();

		assert.deepEqual(toPlainInfo(getMarkdownInternalLinkInfo(child.asEventTarget())), {
			element: link,
			linktext: "Project",
			sourcePath: "Daily/2026-06-02.md",
		});
	});
});

test("markdown internal link info ignores incomplete or non-link targets", () => {
	withDomGlobals(() => {
		const missingSource = new TestElement("a", {
			cls: "internal-link",
			attr: { href: "Project" },
		});
		const emptyHref = new TestElement("a", {
			cls: "internal-link",
			attr: {
				href: "",
				"data-knomo-source-path": "Daily/2026-06-02.md",
			},
		});
		const regularElement = new TestElement("span");

		assert.equal(getMarkdownInternalLinkInfo(null), null);
		assert.equal(getMarkdownInternalLinkInfo(missingSource.asEventTarget()), null);
		assert.equal(getMarkdownInternalLinkInfo(emptyHref.asEventTarget()), null);
		assert.equal(getMarkdownInternalLinkInfo(regularElement.asEventTarget()), null);
	});
});

test("desktop link context menu forwards source path, block/heading/alias/uncreated links and respects disabled or legacy states", () => {
	withDomGlobals(() => {
		const cases = [
			{ label: "same-name note", dataHref: "Shared", sourcePath: "Daily/2026-06-02.md" },
			{ label: "block reference with alias", dataHref: "Daily/2026-06-01#^abc123", sourcePath: "Daily/2026-06-02.md" },
			{ label: "heading reference", dataHref: "Project#Milestone", sourcePath: "Daily/2026-06-02.md" },
			{ label: "uncreated target", dataHref: "Future Note", sourcePath: "Daily/2026-06-02.md" },
		];
		const leaf = { id: "leaf-1" } as never;
		for (const item of cases) {
			const link = new TestElement("a", {
				cls: "internal-link",
				attr: {
					"data-href": item.dataHref,
					href: item.dataHref,
					"data-knomo-source-path": item.sourcePath,
				},
			});
			const calls: Array<{ linktext: string; sourcePath: string; leaf: unknown }> = [];
			let shown = 0;
			let prevented = 0;
			const event = {
				target: link.asEventTarget(),
				preventDefault: () => { prevented += 1; },
			} as unknown as MouseEvent;
			const menuStub = { showAtMouseEvent: () => { events.push("show"); shown += 1; return menuStub; } } as unknown as import("obsidian").Menu;
			const events: string[] = [];
			const handled = handleMarkdownInternalLinkContextMenu(event, {
				isDesktop: true,
				createMenu: () => menuStub,
				handleLinkContextMenu: (_menu, linktext, sourcePath, targetLeaf) => {
					calls.push({ linktext, sourcePath, leaf: targetLeaf });
					return true;
				},
				beforeShowMenu: () => { events.push("before-show"); },
				leaf,
			});
			assert.equal(handled, true, item.label);
			assert.equal(prevented, 1, item.label);
			assert.equal(shown, 1, item.label);
			assert.deepEqual(events, ["before-show", "show"], item.label);
			assert.deepEqual(calls, [{ linktext: item.dataHref, sourcePath: item.sourcePath, leaf }], item.label);
		}

		// 未接管（返回 false）、低版本缺少 handleLinkContextMenu、移动端均不拦截右键，也不触发 beforeShowMenu
		const activeLink = new TestElement("a", {
			cls: "internal-link",
			attr: { "data-href": "Shared", "data-knomo-source-path": "Daily/2026-06-02.md" },
		});
		for (const scenario of [
			{ isDesktop: true, handleLinkContextMenu: () => false },
			{ isDesktop: true, handleLinkContextMenu: undefined },
			{ isDesktop: false, handleLinkContextMenu: () => true },
		]) {
			let shown = 0;
			let prevented = 0;
			let closedPopups = 0;
			const event = {
				target: activeLink.asEventTarget(),
				preventDefault: () => { prevented += 1; },
			} as unknown as MouseEvent;
			const menuStub = { showAtMouseEvent: () => { shown += 1; return menuStub; } } as unknown as import("obsidian").Menu;
			const handled = handleMarkdownInternalLinkContextMenu(event, {
				isDesktop: scenario.isDesktop,
				createMenu: () => menuStub,
				handleLinkContextMenu: scenario.handleLinkContextMenu,
				beforeShowMenu: () => { closedPopups += 1; },
				leaf,
			});
			assert.equal(handled, false);
			assert.equal(prevented, 0);
			assert.equal(shown, 0);
			assert.equal(closedPopups, 0);
		}

		// 只读过渡卡、占位卡、inert 和 aria-disabled 禁用态不响应
		const disabledAttrs: ReadonlyArray<Record<string, string>> = [
			{ "data-knomo-readonly-transition": "true" },
			{ "data-knomo-render-placeholder": "true" },
			{ inert: "" },
			{ "aria-disabled": "true" },
		];
		for (const attr of disabledAttrs) {
			const wrapper = new TestElement("div", { attr });
			const disabledLink = wrapper.createEl("a", {
				cls: "internal-link",
				attr: { "data-href": "Shared", "data-knomo-source-path": "Daily/2026-06-02.md" },
			});
			let called = 0;
			let prevented = 0;
			const event = {
				target: disabledLink.asEventTarget(),
				preventDefault: () => { prevented += 1; },
			} as unknown as MouseEvent;
			assert.equal(getMarkdownInternalLinkInfo(disabledLink.asEventTarget()), null);
			const menuStub = { showAtMouseEvent: () => { called += 1; return menuStub; } } as unknown as import("obsidian").Menu;
			const handled = handleMarkdownInternalLinkContextMenu(event, {
				isDesktop: true,
				createMenu: () => menuStub,
				handleLinkContextMenu: () => { called += 1; return true; },
				leaf,
			});
			assert.equal(handled, false);
			assert.equal(called, 0);
			assert.equal(prevented, 0);
		}
	});
});

function toPlainInfo(info: ReturnType<typeof getMarkdownInternalLinkInfo>): {
	element: TestElement;
	linktext: string;
	sourcePath: string;
} | null {
	if (info === null) {
		return null;
	}
	return {
		element: info.element as unknown as TestElement,
		linktext: info.linktext,
		sourcePath: info.sourcePath,
	};
}

function withDomGlobals(callback: () => void): void {
	const globals = globalThis as unknown as {
		Element?: unknown;
		HTMLAnchorElement?: unknown;
	};
	const previousElement = globals.Element;
	const previousAnchor = globals.HTMLAnchorElement;
	globals.Element = TestElement;
	globals.HTMLAnchorElement = TestElement;
	try {
		callback();
	} finally {
		globals.Element = previousElement;
		globals.HTMLAnchorElement = previousAnchor;
	}
}

interface CreateElementOptions {
	cls?: string;
	attr?: Record<string, string>;
}

class TestElement {
	private readonly children: TestElement[] = [];
	private readonly classes = new Set<string>();
	private readonly attrs = new Map<string, string>();

	constructor(
		private readonly tagName: string,
		options: CreateElementOptions = {},
		private readonly parent: TestElement | null = null,
	) {
		if (options.cls !== undefined) {
			for (const cls of options.cls.split(/\s+/)) {
				if (cls.length > 0) {
					this.classes.add(cls);
				}
			}
		}
		for (const [key, value] of Object.entries(options.attr ?? {})) {
			this.attrs.set(key, value);
		}
	}

	asEventTarget(): EventTarget {
		return this as unknown as EventTarget;
	}

	createSpan(options: CreateElementOptions = {}): TestElement {
		return this.createEl("span", options);
	}

	createEl(tagName: string, options: CreateElementOptions = {}): TestElement {
		const child = new TestElement(tagName, options, this);
		this.children.push(child);
		return child;
	}

	closest(selector: string): TestElement | null {
		let current: TestElement | null = this;
		while (current !== null) {
			if (current.matches(selector)) {
				return current;
			}
			current = current.parent;
		}
		return null;
	}

	instanceOf<T>(constructor: abstract new (...args: never[]) => T): this is T {
		return this instanceof constructor;
	}

	getAttribute(key: string): string | null {
		return this.attrs.get(key) ?? null;
	}

	getAttr(key: string): string | null {
		return this.attrs.get(key) ?? null;
	}

	private matches(selector: string): boolean {
		for (const part of selector.split(",").map(value => value.trim())) {
			const tagClassMatch = part.match(/^([a-z]+)\.([a-z0-9-]+)$/i);
			if (tagClassMatch !== null && this.tagName === tagClassMatch[1] && this.classes.has(tagClassMatch[2])) {
				return true;
			}
			const attrMatch = part.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
			if (attrMatch !== null) {
				const value = this.attrs.get(attrMatch[1]);
				if (value !== undefined && (attrMatch[2] === undefined || value === attrMatch[2])) {
					return true;
				}
			}
		}
		return false;
	}
}
