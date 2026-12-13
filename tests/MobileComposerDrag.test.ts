import assert from "node:assert/strict";
import test from "node:test";
import { resolveHeightDrag } from "../src/ui/MobileComposerDrag";

test("height gestures separate distance, minimum fling and recent speed", () => {
	for (const [mode, direction, distance, fling, result] of [
		["regular", -1, 68, 24, "expand"],
		["expanded", 1, 70, 24, "restore"],
		["regular", 1, 76, 32, "close"],
		["equal", 1, 76, 32, "close"],
	] as const) {
		const release = (dy: number, speed: number) => resolveHeightDrag(mode, direction * dy, direction * speed);
		assert.equal(release(distance - 1, 0), "cancel");
		assert.equal(release(distance, 0), result);
		assert.equal(release(distance + 1, 0), result);
		assert.equal(release(fling - 1, 1200), "cancel");
		assert.equal(release(fling, 649), "cancel");
		assert.equal(release(fling, 650), result);
		assert.equal(release(fling + 1, -900), "cancel");
	}
	assert.equal(resolveHeightDrag("equal", -200, -2000), "cancel");
	assert.equal(resolveHeightDrag("expanded", 400, 2000), "restore");
});
