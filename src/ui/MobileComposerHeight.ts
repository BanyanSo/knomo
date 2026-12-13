import { bindHeightDrag, type HeightMode } from "./MobileComposerDrag";
import type { MobileComposerControllerOptions } from "./MobileComposerController";

type HeightOptions = Pick<MobileComposerControllerOptions,
	"heightLabels" | "renderHeightIcon" | "closeComposerKeepingDraft" | "captureFocusContext" |
	"canChangeHeight" | "canDragClose" | "onGeometryChange" | "getComposerEl" | "getComposerBarEl" |
	"getInputEl" | "getReferencePreviewEl">;

export class MobileComposerHeight {
	private settling?: Animation;
	private expanded = false;
	private equal = false;
	private iconExpanded?: boolean;
	private controls: HTMLElement;
	private handle: HTMLButtonElement;
	private toggle: HTMLButtonElement;
	private observer?: ResizeObserver;
	private scroll?: HTMLElement;
	private max = 0;
	private cancelDrag: () => void;
	draftScroll?: number;

	constructor(private content: HTMLElement, backdrop: HTMLElement, private options: HeightOptions,
		private refresh: () => void, private ready: () => boolean, private canReturn: () => boolean) {
		const doc = content.ownerDocument;
		const labels = options.heightLabels;
		this.controls = doc.createElement("div");
		this.controls.className = "knomo-height-controls";
		content.prepend(this.controls);
		this.handle = doc.createElement("button");
		this.toggle = doc.createElement("button");
		this.handle.className = "knomo-height-handle";
		this.toggle.className = "knomo-height-toggle";
		this.controls.append(this.handle, this.toggle);
		for (const button of [this.handle, this.toggle]) {
			button.type = "button";
			button.addEventListener("mousedown", event => event.preventDefault());
			button.addEventListener("click", event => {
				if (button === this.handle && event.detail && doc.defaultView?.PointerEvent) return;
				this.switchHeight();
			});
		}
		this.cancelDrag = bindHeightDrag(this.handle, () => this.startDrag());
		backdrop.removeAttribute("aria-hidden");
		backdrop.setAttribute("aria-label", labels?.close ?? "Close and keep draft");
		backdrop.setAttribute("role", "button");
		backdrop.tabIndex = 0;
		backdrop.addEventListener("keydown", event => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			if (!event.repeat && this.ready()) options.closeComposerKeepingDraft();
		});
		this.sync();
	}

	private startDrag() {
		const scroll = this.scroll;
		if (!scroll || !this.ready() || this.options.canChangeHeight?.() === false) return;
		this.settling?.cancel();
		const validContext = this.options.captureFocusContext?.();
		const startHeight = scroll.offsetHeight;
		const startTop = scroll.scrollTop;
		const panelHeight = this.content.offsetHeight;
		const canClose = this.options.canDragClose?.() !== false;
		const narrow = canClose && this.canReturn();
		const mode: HeightMode = this.equal ? "equal" : this.expanded ? "expanded" : "regular";
		const regular = Math.min(this.max, Math.max(150, this.options.getInputEl()?.offsetHeight ?? 0));
		return {
			mode,
			valid: () => this.ready() && (!validContext || validContext()) && this.options.canChangeHeight?.() !== false
				&& canClose === (this.options.canDragClose?.() !== false),
			move: (dy: number) => {
				if (this.draftScroll === undefined) {
					this.draftScroll = startTop;
					this.content.classList.add("is-height-dragging");
					this.options.onGeometryChange?.();
				}
				if (mode === "expanded" || dy < 0) {
					scroll.style.height = Math.min(this.max, Math.max(regular, startHeight - dy)) + "px";
					this.content.style.removeProperty("translate");
					if (narrow) this.content.style.removeProperty("clip-path");
				} else if (canClose) {
					scroll.style.height = startHeight + "px";
					this.content.style.translate = "0 " + Math.min(dy, panelHeight) + "px";
					if (narrow) this.content.style.clipPath = "inset(0 " + Math.min(18, dy / 6) + "px 0 " + Math.min(52, dy / 2) + "px round 22px)";
				}
			},
			end: (result: "tap" | "cancel" | "restore" | "expand" | "close", speed: number) => {
				const wasDragging = this.draftScroll !== undefined;
				const offset = this.content.style.translate;
				const clipPath = this.content.style.clipPath;
				if (result !== "close") this.content.style.removeProperty("clip-path");
				const previous = scroll.offsetHeight;
				this.content.classList.remove("is-height-dragging");
				this.draftScroll = undefined;
				this.content.style.removeProperty("translate");
				if (result === "expand" || result === "restore" || result === "tap") this.switchHeight();
				else this.apply();
				if (wasDragging) scroll.scrollTop = startTop;
				if (result === "close" && canClose) {
					this.content.style.translate = offset;
					this.options.closeComposerKeepingDraft();
				} else if (wasDragging && !this.content.closest(".is-reduced-motion")) {
					const timing = { duration: Math.max(120, 210 - Math.abs(speed) / 16), easing: "cubic-bezier(.2,.72,.24,1)" };
					if (offset) this.settling = this.content.animate([{ translate: offset, clipPath: clipPath || "none" },
						{ translate: "0 0", clipPath: clipPath ? "inset(0 round 22px 22px 0 0)" : "none" }], timing);
					else if (previous !== scroll.offsetHeight) {
						this.settling = scroll.animate([{ height: previous + "px" }, { height: scroll.offsetHeight + "px" }], timing);
						this.settling.onfinish = () => this.options.onGeometryChange?.();
					}
				}
			},
		};
	}

	interrupt(): void { this.cancelDrag(); }

	private switchHeight(): void {
		if (!this.ready() || this.equal || this.options.canChangeHeight?.() === false) return;
		this.expanded = !this.expanded;
		this.sync();
		this.apply();
	}

	private apply(): void {
		if (!this.scroll) return;
		this.scroll.style.height = this.expanded ? this.max + "px" : "";
		this.options.onGeometryChange?.();
	}

	private sync(): void {
		const labels = this.options.heightLabels;
		const label = this.equal ? labels?.full ?? "Maximum height" : this.expanded ? labels?.restore ?? "Restore" : labels?.expand ?? "Expand";
		for (const button of [this.handle, this.toggle]) {
			button.setAttribute("aria-label", label);
			button.setAttribute("aria-expanded", String(this.equal || this.expanded));
			button.setAttribute("aria-disabled", String(this.equal));
		}
		const expanded = this.equal || this.expanded;
		if (expanded !== this.iconExpanded) {
			this.iconExpanded = expanded;
			if (this.options.renderHeightIcon) this.options.renderHeightIcon(this.toggle, expanded);
			else this.toggle.textContent = expanded ? "⤡" : "⤢";
		}
	}

	observe(): void {
		const win = this.content.ownerDocument.defaultView!;
		this.observer?.disconnect();
		if (!win.ResizeObserver) return;
		let initial = true;
		this.observer = new win.ResizeObserver(() => {
			if (!initial) this.refresh();
			initial = false;
		});
		for (const el of Array.from(this.content.querySelectorAll(".knomo-status,.knomo-image-status,.knomo-reference-preview,.knomo-composer-bar,.cm-content"))) this.observer.observe(el);
	}

	measure(height: number): number | undefined {
		const composer = this.options.getComposerEl();
		const scroll = composer?.querySelector<HTMLElement>(".cm-scroller");
		const area = composer?.querySelector<HTMLElement>(".knomo-composer-input-area");
		const bar = this.options.getComposerBarEl();
		if (!composer || !scroll || !area || !bar || !bar.offsetHeight) return;
		this.scroll = scroll;
		const win = composer.ownerDocument.defaultView!;
		const px = (el: HTMLElement, key: keyof CSSStyleDeclaration) => parseFloat(String(win.getComputedStyle(el)[key])) || 0;
		const box = (el: HTMLElement) => px(el, "paddingTop") + px(el, "paddingBottom") + px(el, "borderTopWidth") + px(el, "borderBottomWidth");
		const occupied = (el: HTMLElement | null) => el?.offsetHeight ? el.offsetHeight + px(el, "marginTop") + px(el, "marginBottom") : 0;
		const ref = this.options.getReferencePreviewEl();
		const input = this.options.getInputEl();
		const line = input ? Math.ceil(px(input, "lineHeight") || px(input, "fontSize") * 1.5) + 4 : 32;
		const status = composer.querySelector<HTMLElement>(".knomo-status");
		const images = composer.querySelector<HTMLElement>(".knomo-image-status");
		const remaining = () => height - box(composer) - box(area) - occupied(bar) - occupied(ref) - occupied(status) - occupied(images);
		this.content.classList.remove("is-compact-panel", "is-minimal-panel");
		this.content.style.removeProperty("--knomo-reference-lines");
		this.content.style.removeProperty("--knomo-feedback-height");
		let max = remaining();
		if (max < 150) {
			this.content.classList.add("is-compact-panel");
			max = remaining();
			if (max < 150 && ref?.offsetHeight) {
				const text = ref.querySelector<HTMLElement>(".knomo-reference-content");
				const row = text && px(text, "lineHeight") || 20;
				const lines = Math.max(1, Math.floor((text?.offsetHeight ?? 0) / row - (150 - max) / row));
				this.content.style.setProperty("--knomo-reference-lines", String(lines));
				max = remaining();
			}
			if (max < line) {
				this.content.classList.add("is-minimal-panel");
				max = remaining();
				const count = Number(!!status?.offsetHeight) + Number(!!images?.offsetHeight);
				if (max < line && count) {
					const budget = (max + occupied(status) + occupied(images) - line) / count;
					this.content.style.setProperty("--knomo-feedback-height", Math.max(24, Math.floor(budget) - 4) + "px");
					max = remaining();
				}
			}
		}
		const nextMax = Math.max(line, Math.floor(max));
		const equal = nextMax <= Math.max(150, input?.offsetHeight ?? 0) + 1;
		if (nextMax !== this.max || equal !== this.equal || this.options.canChangeHeight?.() === false) this.interrupt();
		this.max = nextMax;
		this.equal = equal;
		this.sync();
		if (this.draftScroll === undefined) this.apply();
		return this.max;
	}

	reset(): void {
		this.interrupt();
		this.settling?.cancel();
		this.content.style.removeProperty("translate");
		this.observer?.disconnect();
		this.expanded = false;
		if (this.scroll) this.scroll.style.removeProperty("height");
	}
}
