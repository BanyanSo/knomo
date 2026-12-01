import test from "node:test";
import assert from "node:assert/strict";
import { ensureObsidianStub } from "./helpers/obsidianStub";

test("parses localized month names through the current Obsidian Moment locale", async () => {
	await ensureObsidianStub();
	const { moment } = await import("obsidian");
	const { parseDailyNoteDateFromPath } = await import("../src/utils/dailyNotes");
	moment.locale("fr");

	const fullMonth = parseDailyNoteDateFromPath("Daily/18 juin 2026.md", {
		folder: "Daily",
		format: "DD MMMM YYYY",
	});
	const abbreviatedMonth = parseDailyNoteDateFromPath("Daily/18 févr. 2026.md", {
		folder: "Daily",
		format: "DD MMM YYYY",
	});

	assert.deepEqual(toDateParts(fullMonth), [2026, 6, 18]);
	assert.deepEqual(toDateParts(abbreviatedMonth), [2026, 2, 18]);
	assert.equal(parseDailyNoteDateFromPath("Daily/18 inconnu 2026.md", {
		folder: "Daily",
		format: "DD MMMM YYYY",
	}), null);
});

test("keeps static English and Chinese month compatibility", async () => {
	await ensureObsidianStub();
	const { parseDailyNoteDateFromPath } = await import("../src/utils/dailyNotes");

	assert.deepEqual(toDateParts(parseDailyNoteDateFromPath("18 February 2026.md", {
		folder: null,
		format: "DD MMMM YYYY",
	})), [2026, 2, 18]);
	assert.deepEqual(toDateParts(parseDailyNoteDateFromPath("2026-二月-18.md", {
		folder: null,
		format: "YYYY-MMMM-DD",
	})), [2026, 2, 18]);
});

test("parses ordinal-day and ISO week daily note formats through Obsidian Moment", async () => {
	await ensureObsidianStub();
	const { parseDailyNoteDateFromPath } = await import("../src/utils/dailyNotes");

	assert.deepEqual(toDateParts(parseDailyNoteDateFromPath("Daily/2026-172.md", {
		folder: "Daily",
		format: "YYYY-DDD",
	})), [2026, 6, 21]);
	assert.deepEqual(toDateParts(parseDailyNoteDateFromPath("Daily/2026-W25-7.md", {
		folder: "Daily",
		format: "GGGG-[W]WW-E",
	})), [2026, 6, 21]);
});

function toDateParts(date: Date | null): [number, number, number] | null {
	return date === null ? null : [date.getFullYear(), date.getMonth() + 1, date.getDate()];
}

test("uses the basename only for filename formats in a dedicated Daily directory", async () => {
	await ensureObsidianStub();
	const { moment } = await import("obsidian");
	const { getDailyPathRules, parseDailyNoteDateFromPath } = await import("../src/utils/dailyNotes");
	moment.locale("en");
	const dedicated = { folder: "Daily", format: "YYYY-MM-DD" };
	const expected = [2026, 11, 21];
	const cases: Array<[string, typeof dedicated | { folder: null; format: string }, number[] | null]> = [
		["Daily/2026/11/2026-11-21.md", dedicated, expected],
		["Daily/Archive/2026-11-21.md", dedicated, expected],
		["Daily-backup/2026-11-21.md", dedicated, null],
		["Daily/Archive/2026-02-30.md", dedicated, null],
		["Daily/2026/11/21.md", dedicated, null],
		["Daily/2026/11/21.md", { ...dedicated, format: "YYYY/MM/DD" }, expected],
		["Daily/2026/11/2026-11-21.md", { ...dedicated, format: "YYYY/MM/YYYY-MM-DD" }, expected],
		["Daily/2025/10/2026-11-21.md", { ...dedicated, format: "YYYY/MM/YYYY-MM-DD" }, null],
		["Daily/11/21/2026.md", { ...dedicated, format: "L" }, expected],
		["Daily/Archives/Date 2026-11-21.md", { ...dedicated, format: "[Date ]YYYY-MM-DD" }, expected],
		["Project/2026-11-21.md", { ...dedicated, folder: null }, null],
		["Project/2026/11/21.md", { folder: null, format: "YYYY/MM/DD" }, null],
		["2026/11/21.md", { folder: null, format: "YYYY/MM/DD" }, expected],
		["Daily/2026-366.md", { ...dedicated, format: "YYYY-DDD" }, null],
		["Daily/2026-W25-8.md", { ...dedicated, format: "GGGG-[W]WW-E" }, null],
	];
	for (const [path, config, date] of cases) assert.deepEqual(toDateParts(parseDailyNoteDateFromPath(path, config)), date, path);
	assert.equal(parseDailyNoteDateFromPath("Daily/Archive/2026-11-21.md", { ...dedicated, template: "Daily/Archive/2026-11-21" }), null);
	assert.equal(getDailyPathRules("YYYY-MM").complete, false);
	assert.equal(getDailyPathRules("GGGG-[W]WW").complete, false);
});

test("keeps strict German ordinal Daily dates and rejects contradictory day tokens", async () => {
	await ensureObsidianStub();
	const { moment } = await import("obsidian");
	const { parseDailyNoteDateFromPath } = await import("../src/utils/dailyNotes");
	const { DailyNoteService } = await import("../src/services/DailyNoteService");
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const config = { folder: "Daily", format: "YYYY-MM-Do" };
	const archive = "Daily/Archive/2026-11-21..md";
	const generated = "Daily/2026-11-21..md";
	moment.locale("de");
	try {
		assert.deepEqual(toDateParts(parseDailyNoteDateFromPath(archive, config)), [2026, 11, 21]);
		assert.equal(parseDailyNoteDateFromPath("Daily/2026-11-31..md", config), null);
		assert.deepEqual(toDateParts(parseDailyNoteDateFromPath("Daily/2026-11-21.-21.md", { ...config, format: "YYYY-MM-Do-DD" })), [2026, 11, 21]);
		assert.equal(parseDailyNoteDateFromPath("Daily/2026-11-21.-22.md", { ...config, format: "YYYY-MM-Do-DD" }), null);
		const vault = new InMemoryVault({ [archive]: "- 09:00 archived" });
		const service = new DailyNoteService(vault.app);
		assert.equal((await service.getOrCreateDailyNoteForDateWithConfig(new Date(2026, 10, 21), config)).path, generated);
	} finally { moment.locale("en"); }
});
