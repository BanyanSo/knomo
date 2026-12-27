import type { JSDOM } from "jsdom";

interface ElOptions {
	cls?: string;
	text?: string;
	attr?: Record<string, string>;
}

/** 为 JSDOM 窗口挂载 Obsidian 风格 DOM 扩展方法，供各阶段测试共用。 */
export function attachDomHelpers(win: JSDOM["window"]): void {
	const doc = win.document;
	Object.assign(win.HTMLElement.prototype, {
		instanceOf(this: HTMLElement, type: typeof HTMLElement) { return this instanceof type; },
		addClass(this: HTMLElement, ...names: string[]) {
			for (const name of names) {
				for (const part of name.split(/\s+/u).filter(Boolean)) this.classList.add(part);
			}
		},
		removeClass(this: HTMLElement, ...names: string[]) {
			for (const name of names) {
				for (const part of name.split(/\s+/u).filter(Boolean)) this.classList.remove(part);
			}
		},
		hasClass(this: HTMLElement, name: string) { return this.classList.contains(name); },
		toggleClass(this: HTMLElement, name: string, force: boolean) { this.classList.toggle(name, force); },
		find(this: HTMLElement, selector: string) { return this.querySelector(selector); },
		findAll(this: HTMLElement, selector: string) { return Array.from(this.querySelectorAll(selector)); },
		getAttr(this: HTMLElement, name: string) { return this.getAttribute(name); },
		setAttr(this: HTMLElement, name: string, value: string) { this.setAttribute(name, value); },
		setAttrs(this: HTMLElement, attrs: Record<string, string>) {
			for (const [key, value] of Object.entries(attrs)) this.setAttribute(key, value);
		},
		setText(this: HTMLElement, value: string) { this.textContent = value; },
		getText(this: HTMLElement) { return this.textContent ?? ""; },
		empty(this: HTMLElement) { this.replaceChildren(); },
		detach(this: HTMLElement) { this.remove(); },
		setCssProps(this: HTMLElement, props: Record<string, string>) {
			for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
		},
		createEl(this: HTMLElement, tag: string, options: ElOptions = {}) {
			const el = doc.createElement(tag);
			if (options.cls) el.className = options.cls;
			if (options.text !== undefined) el.textContent = options.text;
			for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
			this.appendChild(el);
			return el;
		},
		createDiv(this: HTMLElement, options: ElOptions = {}) { return this.createEl("div", options); },
		createSpan(this: HTMLElement, options: ElOptions = {}) { return this.createEl("span", options); },
	});
}
