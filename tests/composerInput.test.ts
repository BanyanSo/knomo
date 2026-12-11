import test from "node:test";
import assert from "node:assert/strict";

import { getHashInsertionText, getListEnterPatch, getListEnterPatchAfterNativeNewline, getListEnterPatchForNativeInput, getTagQueryAtCursor, replaceTagQueryWithSuggestion } from "../src/utils/composerInput";
import { parseMemoTags } from "../src/utils/markdown";

test("inserts a spaced hash after existing content", () => {
	assert.equal(getHashInsertionText("今天记录", 4), " #");
});

test("keeps hash at the start of text and after whitespace", () => {
	assert.equal(getHashInsertionText("", 0), "#");
	assert.equal(getHashInsertionText("今天记录 ", 5), "#");
	assert.equal(getHashInsertionText("第一行\n", 4), "#");
});

test("detects tag query around the cursor", () => {
	assert.deepEqual(getTagQueryAtCursor("今天 #pro", 7), {
		from: 3,
		to: 7,
		query: "pro",
	});
	assert.deepEqual(getTagQueryAtCursor("#project", 8), {
		from: 0,
		to: 8,
		query: "project",
	});
	assert.deepEqual(getTagQueryAtCursor("第一行\n#daily", 10), {
		from: 4,
		to: 10,
		query: "daily",
	});
	assert.equal(getTagQueryAtCursor("今天#pro", 6), null);
});

test("requires a collapsed cursor at the tag end and accepts adjacent punctuation", () => {
	for (const suffix of ["ning", "123", "/5k", "步", "_log", "-log", "𠮷", "\u0301", "😀", "🇨🇳", "★"]) {
		assert.equal(getTagQueryAtCursor("#run" + suffix, 4), null, suffix);
	}
	for (const suffix of ["，今天", ", today", "。", "+", "]", "\n"]) {
		assert.deepEqual(getTagQueryAtCursor("#run" + suffix, 4), { from: 0, to: 4, query: "run" });
	}
	assert.equal(getTagQueryAtCursor("#run", 1, 4), null);
	assert.deepEqual(getTagQueryAtCursor("#运动/跑步", 6), { from: 0, to: 6, query: "运动/跑步" });
});

test("replaces current tag query with selected suggestion", () => {
	assert.deepEqual(replaceTagQueryWithSuggestion("今天 #pro 明天", { from: 3, to: 7, query: "pro" }, "project/knomo"), {
		value: "今天 #project/knomo 明天",
		cursor: 18,
	});
	assert.deepEqual(replaceTagQueryWithSuggestion("今天 #pro明天", { from: 3, to: 7, query: "pro" }, "project/knomo"), {
		value: "今天 #project/knomo 明天",
		cursor: 18,
	});
});

test("tag confirmation adds a space before preserved line breaks and leaves the cursor after it", () => {
	for (const suffix of ["\n下一行", "\r\n下一行", "\r下一行", "\n", "\n\n下一行"]) {
		assert.deepEqual(replaceTagQueryWithSuggestion(`今天 #pro${suffix}`, { from: 3, to: 7, query: "pro" }, "#project/knomo"), {
			value: `今天 #project/knomo ${suffix}`,
			cursor: 18,
		}, JSON.stringify(suffix));
	}
});

test("tag confirmation reuses horizontal whitespace and separates text or document end", () => {
	for (const [suffix, expectedSuffix] of [[" 明天", " 明天"], ["\t明天", "\t明天"], ["  \n明天", "  \n明天"], ["明天", " 明天"], ["", " "]]) {
		assert.deepEqual(replaceTagQueryWithSuggestion(`今天 #pro${suffix}`, { from: 3, to: 7, query: "pro" }, "project/knomo"), {
			value: `今天 #project/knomo${expectedSuffix}`,
			cursor: 18,
		}, JSON.stringify(suffix));
	}
});

test("continues and exits Markdown bullet lists", () => {
	assert.deepEqual(getListEnterPatch("- abc", 5, 5), {
		value: "- abc\n- ",
		cursor: 8,
	});
	assert.deepEqual(getListEnterPatch("- abc\n- ", 8, 8), {
		value: "- abc\n",
		cursor: 6,
	});
	assert.deepEqual(getListEnterPatch("- ", 2, 2), {
		value: "",
		cursor: 0,
	});
	assert.deepEqual(getListEnterPatch("-", 1, 1), {
		value: "",
		cursor: 0,
	});
	assert.deepEqual(getListEnterPatch("  - abc", 7, 7), {
		value: "  - abc\n  - ",
		cursor: 12,
	});
	assert.deepEqual(getListEnterPatch("  - ", 4, 4), {
		value: "  ",
		cursor: 2,
	});
});

test("continues and exits Markdown ordered lists", () => {
	assert.deepEqual(getListEnterPatch("1. abc", 6, 6), {
		value: "1. abc\n2. ",
		cursor: 10,
	});
	assert.deepEqual(getListEnterPatch("1. abc\n2. ", 10, 10), {
		value: "1. abc\n",
		cursor: 7,
	});
	assert.deepEqual(getListEnterPatch("2.", 2, 2), {
		value: "",
		cursor: 0,
	});
	assert.equal(getListEnterPatch("plain", 5, 5), null);
	assert.equal(getListEnterPatch("- hello", 0, 7), null);
});

test("continues Markdown task lists with unchecked tasks", () => {
	assert.deepEqual(getListEnterPatch("- [ ] task", 10, 10), {
		value: "- [ ] task\n- [ ] ",
		cursor: 17,
	});
	assert.deepEqual(getListEnterPatch("- [x] done", 10, 10), {
		value: "- [x] done\n- [ ] ",
		cursor: 17,
	});
	assert.deepEqual(getListEnterPatch("- [-] cancelled", 15, 15), {
		value: "- [-] cancelled\n- [ ] ",
		cursor: 22,
	});
});

test("exits empty Markdown task lists", () => {
	assert.deepEqual(getListEnterPatch("- [ ]", 5, 5), {
		value: "",
		cursor: 0,
	});
	assert.deepEqual(getListEnterPatch("  - [ ] ", 8, 8), {
		value: "  ",
		cursor: 2,
	});
});

test("continues nested and ordered Markdown task lists", () => {
	assert.deepEqual(getListEnterPatch("  - [ ] child", 13, 13), {
		value: "  - [ ] child\n  - [ ] ",
		cursor: 22,
	});
	assert.deepEqual(getListEnterPatch("2. [x] done", 11, 11), {
		value: "2. [x] done\n3. [ ] ",
		cursor: 19,
	});
});

test("editor Enter only continues tasks outside fenced examples", () => {
	for (const indent of ["", "    "]) {
		const prefix = indent === "" ? [] : ["1. parent"];
		const example = [...prefix, indent + "```text", indent + "```ts", indent + "- [x] example"].join("\n");
		assert.equal(getListEnterPatch(example, example.length, example.length), null);
		const nativeExample = example + "\n";
		assert.equal(getListEnterPatchForNativeInput(example, nativeExample, nativeExample.length, nativeExample.length), null);
		const real = [example, indent + "```` \t", "- [x] real"].join("\n");
		const expected = { value: real + "\n- [ ] ", cursor: real.length + 7 };
		assert.deepEqual(getListEnterPatch(real, real.length, real.length), expected);
		const nativeReal = real + "\n";
		assert.deepEqual(getListEnterPatchForNativeInput(real, nativeReal, nativeReal.length, nativeReal.length), expected);
	}
});

test("corrects native newline insertion in Markdown bullet lists", () => {
	assert.deepEqual(getListEnterPatchAfterNativeNewline("- abc\n", 6, 6), {
		value: "- abc\n- ",
		cursor: 8,
	});
	assert.deepEqual(getListEnterPatchAfterNativeNewline("- abc\n- \n", 9, 9), {
		value: "- abc\n",
		cursor: 6,
	});
	assert.deepEqual(getListEnterPatchAfterNativeNewline("- \n", 3, 3), {
		value: "",
		cursor: 0,
	});
	assert.equal(getListEnterPatchAfterNativeNewline("plain\n", 6, 6), null);
});

test("corrects native newline insertion in Markdown ordered lists", () => {
	assert.deepEqual(getListEnterPatchAfterNativeNewline("1. abc\n", 7, 7), {
		value: "1. abc\n2. ",
		cursor: 10,
	});
	assert.deepEqual(getListEnterPatchAfterNativeNewline("1. abc\n2. \n", 11, 11), {
		value: "1. abc\n",
		cursor: 7,
	});
	assert.equal(getListEnterPatchAfterNativeNewline("1. abc\n", 0, 7), null);
});

test("corrects native newline insertion in Markdown task lists", () => {
	assert.deepEqual(getListEnterPatchAfterNativeNewline("- [x] done\n", 11, 11), {
		value: "- [x] done\n- [ ] ",
		cursor: 17,
	});
	assert.deepEqual(getListEnterPatchAfterNativeNewline("- [ ] \n", 7, 7), {
		value: "",
		cursor: 0,
	});
});

test("corrects list Enter when keyboard inputType is not reliable", () => {
	assert.deepEqual(getListEnterPatchForNativeInput("- abc", "- abc\n", 6, 6), {
		value: "- abc\n- ",
		cursor: 8,
	});
	assert.deepEqual(getListEnterPatchForNativeInput("- ", "- \n", 3, 3), {
		value: "",
		cursor: 0,
	});
	assert.equal(getListEnterPatchForNativeInput("- abc", "- abc\nextra", 6, 6), null);
});

test("corrects mobile list Enter when candidate confirmation and newline share one input", () => {
	assert.equal(getListEnterPatchForNativeInput("- ni", "- 你好\n", 5, 5), null);
	assert.deepEqual(getListEnterPatchForNativeInput("- ni", "- 你好\n", 5, 5, {
		allowTextChangeWithNewline: true,
	}), {
		value: "- 你好\n- ",
		cursor: 7,
	});
	assert.deepEqual(getListEnterPatchForNativeInput("- item\n-", "- item\n- \n", 10, 10, {
		allowTextChangeWithNewline: true,
	}), {
		value: "- item\n",
		cursor: 7,
	});
});

test("corrects mobile list Enter when native input omits marker spacing", () => {
	assert.equal(getListEnterPatchForNativeInput("- abc", "- abc\n-", 7, 7), null);
	assert.deepEqual(getListEnterPatchForNativeInput("- abc", "- abc\n-", 7, 7, {
		allowInsertedMarkerCorrection: true,
	}), {
		value: "- abc\n- ",
		cursor: 8,
	});
	assert.deepEqual(getListEnterPatchForNativeInput("1. abc", "1. abc\n2.", 9, 9, {
		allowInsertedMarkerCorrection: true,
	}), {
		value: "1. abc\n2. ",
		cursor: 10,
	});
	assert.deepEqual(getListEnterPatchForNativeInput("- [x] done", "- [x] done\n- [ ]", 16, 16, {
		allowInsertedMarkerCorrection: true,
	}), {
		value: "- [x] done\n- [ ] ",
		cursor: 17,
	});
	assert.equal(getListEnterPatchForNativeInput("- ", "- \n-", 4, 4, {
		allowInsertedMarkerCorrection: true,
	}), null);
	assert.deepEqual(getListEnterPatchForNativeInput("- ni", "- 你好\n-", 6, 6, {
		allowTextChangeWithNewline: true,
		allowInsertedMarkerCorrection: true,
	}), {
		value: "- 你好\n- ",
		cursor: 7,
	});
});

test("parses tags at content and line starts", () => {
	assert.deepEqual(parseMemoTags("#daily\n第二行 #project/knomo\n#idea"), ["daily", "project/knomo", "idea"]);
});
