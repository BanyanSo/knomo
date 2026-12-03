const path = require("node:path");
const { dot } = require("node:test/reporters");

module.exports = async function* timingReporter(events) {
	const files = new Map();
	const details = [];
	let counts;
	const observe = async function* () {
		for await (const event of events) {
			if (event.type === "test:summary" && event.data.file) {
				files.set(event.data.file, event.data.duration_ms);
			}
			if (event.type === "test:summary" && !event.data.file) {
				counts = event.data.counts;
			}
			if (event.type === "test:stderr" && event.data.message.startsWith("[timing]")) {
				details.push(event.data.message);
			}
			yield event;
		}
	};
	yield* dot(observe());
	if (counts) yield `[timing] Passed: ${counts.passed}, failed: ${counts.failed}, skipped: ${counts.skipped}\n`;
	yield* details;
	for (const [file, duration] of [...files].sort((left, right) => right[1] - left[1]).slice(0, 5)) {
		yield `[timing] ${path.basename(file)}: ${duration.toFixed(0)} ms\n`;
	}
};
