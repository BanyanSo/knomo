export const MOBILE_COMPOSER_HEIGHT_VAR = "--knomo-mobile-composer-height";
export const MOBILE_COMPOSER_TRANSLATE_VAR = "--knomo-mobile-composer-translate";
export const MOBILE_COMPOSER_CLIP_PATH_VAR = "--knomo-mobile-composer-clip-path";

// 只裁剪外壳。键盘移动时，起点和补底使用同一套窗口坐标。
export class MobileComposerMotion {
	private origin?: { button: HTMLElement; x: number; y: number; size: number; width: number; height: number };
	private badge?: HTMLElement;
	private returning?: Animation;
	private watchFrame = 0;
	private revealTimer?: number;
	private reversing?: Animation;

	constructor(private layer: HTMLElement, private content: HTMLElement, reveal: () => void) {
		const finish = () => {
			this.finishEntry();
			reveal();
		};
		content.addEventListener("beforeinput", finish, true);
		content.addEventListener("compositionstart", finish, true);
		content.addEventListener("animationend", event => {
			if (event.target === content) this.finishEntry();
		});
		const guard = (event: Event) => {
			if (!layer.classList.contains("is-active")) return;
			if (layer.classList.contains("is-closing") ||
				((!layer.classList.contains("is-open") || layer.classList.contains("is-revealing")) &&
				(event.target as Element).closest("button, [role=button]"))) {
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		};
		for (const type of ["pointerdown", "touchstart", "mousedown", "click"]) {
			content.addEventListener(type, guard, { capture: true, passive: false });
		}
	}

	start(button?: HTMLElement): void {
		this.reset();
		const win = this.layer.ownerDocument.defaultView!;
		if (!button?.isConnected || button.ownerDocument !== this.layer.ownerDocument ||
			button.getAttribute("aria-hidden") === "true" || !win.CSS?.supports("clip-path", "inset(1px round 1px)")) return;
		const rect = button.getBoundingClientRect();
		const size = button.offsetWidth;
		const style = win.getComputedStyle(button);
		if (!win.DOMMatrixReadOnly || !size || !rect.height || rect.left < 0 || rect.top < 0 || rect.right > win.innerWidth ||
			rect.bottom > win.innerHeight || style.visibility !== "visible" || Number(style.opacity) === 0) return;
		const x = rect.left + (rect.width - size) / 2;
		const y = rect.top + (rect.height - size) / 2 - new win.DOMMatrixReadOnly(style.transform === "none" ? undefined : style.transform).m42;
		this.origin = { button, x, y, size, width: win.innerWidth, height: win.innerHeight };
		button.classList.add("knomo-origin-hidden");
		if (this.layer.classList.contains("is-reduced-motion")) return;
		this.layer.setCssProps({
			"--knomo-origin-x": x + "px", "--knomo-origin-y": y + "px",
			"--knomo-origin-size": size + "px", "--knomo-origin-radius": size / 2 + "px",
		});
		this.layer.classList.add("has-create-origin");
		this.badge = this.layer.createDiv({ cls: "knomo-origin-badge", attr: { "aria-hidden": "true" } });
		const icon = button.querySelector("svg");
		if (icon) this.badge.appendChild(icon.cloneNode(true));
	}

	reveal(): void {
		if (!this.layer.classList.contains("is-reduced-motion") && !this.layer.classList.contains("is-entry-complete")
			&& this.layer.ownerDocument.defaultView?.CSS?.supports("clip-path", "inset(1px round 1px)")) {
			this.layer.classList.add("is-revealing");
			// 主题禁用动画或 WebView 未发出结束事件时也要释放操作。
			const timeout = this.layer.classList.contains("has-create-origin") ? 440 : 320;
			this.revealTimer = this.layer.ownerDocument.defaultView.setTimeout(() => this.finishEntry(), timeout);
		}
	}

	finishEntry(): void {
		this.layer.ownerDocument.defaultView!.clearTimeout(this.revealTimer);
		this.layer.classList.add("is-entry-complete");
		this.layer.classList.remove("is-revealing");
		this.badge?.remove();
	}

	contains(event: MouseEvent): boolean {
		if (!event.detail && !event.clientX && !event.clientY) return false;
		const rect = this.content.getBoundingClientRect();
		return event.clientY >= rect.top && event.clientX >= rect.left && event.clientX <= rect.right;
	}

	reliableTarget(): boolean {
		if (!this.origin) return false;
		const { button, x, y, size, width, height } = this.origin;
		const win = this.layer.ownerDocument.defaultView!;
		if (!button.isConnected || win.innerWidth !== width || win.innerHeight !== height ||
			button.ownerDocument !== this.layer.ownerDocument || button.ownerDocument.body.classList.contains("knomo-mobile-search-active")) return false;
		const rect = button.getBoundingClientRect();
		const viewport = win.visualViewport;
		return Math.abs(rect.left - x) <= 2 && Math.abs(rect.top - y) <= 2 &&
			Math.abs(rect.width - size) <= 2 && Math.abs(rect.height - size) <= 2 &&
			(!viewport || (rect.bottom <= viewport.offsetTop + viewport.height && rect.right <= viewport.offsetLeft + viewport.width));
	}

	pauseEntry(): void {
		this.layer.ownerDocument.defaultView!.clearTimeout(this.revealTimer);
	}

	returnToButton(active: () => boolean): void {
		if (!this.origin || !active() || !this.reliableTarget() || this.layer.classList.contains("is-reduced-motion")
			|| !this.content.animate) return;
		const { x, y, size } = this.origin;
		const win = this.layer.ownerDocument.defaultView!;
		const rect = this.content.getBoundingClientRect();
		if (rect.top > y || rect.bottom < y + size) return;
		const start = win.getComputedStyle(this.content).clipPath;
		this.content.style.removeProperty(MOBILE_COMPOSER_CLIP_PATH_VAR);
		this.layer.classList.add("is-returning");
		const clipPath = "inset(" + [y - rect.top, rect.right - x - size, rect.bottom - y - size, x - rect.left]
			.map(value => value + "px").join(" ") + " round " + size / 2 + "px)";
		this.returning = this.content.animate([
			{ clipPath: start === "none" ? "inset(0px round 22px 22px 0px 0px)" : start },
			{ clipPath },
		], { duration: 210, easing: "cubic-bezier(.32,.06,.22,1)", fill: "both" });
		const watch = () => {
			if (!active() || !this.reliableTarget()) {
				const currentClipPath = win.getComputedStyle(this.content).clipPath;
				if (currentClipPath && currentClipPath !== "none") {
					this.content.setCssProps({ [MOBILE_COMPOSER_CLIP_PATH_VAR]: currentClipPath });
				}
				this.cancelReturn();
			} else if (this.returning?.playState === "running") this.watchFrame = win.requestAnimationFrame(watch);
		};
		this.watchFrame = win.requestAnimationFrame(watch);
	}

	private cancelReturn(): void {
		this.layer.ownerDocument.defaultView!.cancelAnimationFrame(this.watchFrame);
		this.returning?.cancel();
		this.returning = undefined;
		this.layer.classList.remove("is-returning");
	}

	freeze(): void {
		this.content.setCssProps({ [MOBILE_COMPOSER_HEIGHT_VAR]: this.content.offsetHeight + "px" });
		this.layer.classList.add("is-replacing-draft");
	}

	resume(): void {
		const win = this.layer.ownerDocument.defaultView!;
		this.reversing?.cancel();
		const clipPath = this.returning && win.getComputedStyle(this.content).clipPath;
		this.cancelReturn();
		this.content.style.removeProperty(MOBILE_COMPOSER_CLIP_PATH_VAR);
		if (clipPath && this.layer.classList.contains("is-active") && !this.layer.classList.contains("is-reduced-motion")) {
			this.reversing = this.content.animate([{ clipPath }, { clipPath: "inset(0px round 22px 22px 0px 0px)" }], { duration: 170, easing: "ease-out" });
		}
		this.content.style.removeProperty(MOBILE_COMPOSER_HEIGHT_VAR);
		this.content.style.removeProperty(MOBILE_COMPOSER_TRANSLATE_VAR);
		this.layer.classList.remove("is-replacing-draft");
		this.finishEntry();
	}

	reset(): void {
		this.cancelReturn();
		this.resume();
		this.layer.classList.remove("has-create-origin", "is-entry-complete");
		this.origin?.button.classList.remove("knomo-origin-hidden");
		this.origin = undefined;
		this.badge = undefined;
	}
}
