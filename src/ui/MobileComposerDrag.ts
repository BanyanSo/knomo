import { guardSuggestionTouchClickThrough } from "./composerSuggestInteraction";

export type HeightMode = "regular" | "expanded" | "equal";
type Result = "expand" | "restore" | "close" | "cancel" | "tap";

export function resolveHeightDrag(mode: HeightMode, dy: number, speed: number): Result {
	const up = dy < 0;
	if (up && mode !== "regular") return "cancel";
	const close = !up && mode !== "expanded";
	const distance = Math.abs(dy);
	const fling = distance >= (close ? 32 : 24) && speed * Math.sign(dy) >= 650;
	if (!fling && distance < (up ? 68 : close ? 76 : 70)) return "cancel";
	return up ? "expand" : close ? "close" : "restore";
}

interface HeightDragSession {
	mode: HeightMode;
	valid(): boolean;
	move(dy: number): void;
	end(result: Result, speed: number): void;
}

// 只在把手按下期间监听窗口，捕获丢失、失焦、第二根手指和会话变化均取消。
export function bindHeightDrag(handle: HTMLButtonElement, start: () => HeightDragSession | undefined): () => void {
	const win = handle.ownerDocument.defaultView!;
	let cancel: (() => void) | undefined;
	handle.addEventListener("pointerdown", down => {
		down.preventDefault();
		if (down.button !== 0 || !down.isPrimary || cancel) return;
		const session = start();
		if (!session) return;
		const abort = new win.AbortController();
		const options = { capture: true, signal: abort.signal };
		const id = down.pointerId;
		let frame = 0, dy = 0, vertical = false;
		let samples = [down];
		const finish = (result: Result, speed = 0) => {
			abort.abort();
			if (frame) win.cancelAnimationFrame(frame);
			cancel = undefined;
			if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
			session.end(result, speed);
		};
		cancel = () => finish("cancel");
		const move = (e: PointerEvent) => {
			if (e.pointerId !== id) return;
			if (!session.valid()) return finish("cancel");
			const dx = e.clientX - down.clientX;
			dy = e.clientY - down.clientY;
			if (Math.hypot(dx, dy) > 8) {
				if (Math.abs(dy) <= Math.abs(dx) * 1.5) return finish("cancel");
				vertical = true;
			}
			const last = samples[samples.length - 1];
			const delta = e.clientY - last.clientY;
			if (delta * (last.clientY - samples[0].clientY) < 0) samples = [last];
			samples.push(e);
			while (samples.length > 1 && e.timeStamp - samples[0].timeStamp > 100) samples.shift();
			if (e.type === "pointerup") {
				if (e.pointerType === "touch") guardSuggestionTouchClickThrough(e, handle, () => {});
				const duration = e.timeStamp - down.timeStamp;
				if (!vertical) return finish(duration < 500 ? "tap" : "cancel");
				const dt = e.timeStamp - samples[0].timeStamp;
				const speed = dt > 0 ? (e.clientY - samples[0].clientY) * 1000 / dt : 0;
				return finish(resolveHeightDrag(session.mode, dy, speed), speed);
			}
			if (vertical && !frame) frame = win.requestAnimationFrame(() => {
				frame = 0;
				if (!session.valid()) finish("cancel");
				else session.move(dy);
			});
		};
		handle.setPointerCapture(id);
		win.addEventListener("pointermove", move, options);
		win.addEventListener("pointerup", move, options);
		for (const type of ["pointercancel", "lostpointercapture", "pointerdown", "blur", "orientationchange", "compositionstart", "composer-reset"]) {
			win.addEventListener(type, cancel, options);
		}
	});
	return () => cancel?.();
}
